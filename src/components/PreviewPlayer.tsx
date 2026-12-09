import { CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { useEditorStore } from "../store/editorStore";
import {
  activeFxClipAt,
  activeMaskClipAt,
  cssFilterForEffect,
  DEFAULT_TEXT,
  isStillClip,
  isTextClip,
  TextStyle,
  TimelineClip,
} from "../types/editor";
import { resolveMediaUrl } from "../lib/mediaUrl";
import { setElementGain, VOLUME_MAX } from "../lib/audioEngine";
import { stopPreviewAudio, syncPreviewAudio } from "../lib/previewAudio";
import { animCssTransform, clipAnimAt } from "../lib/clipAnimations";
import { vignetteAngles, vignetteGradient } from "../lib/lookFilter";
import { getLivePlayhead, setLivePlayhead } from "../lib/playheadClock";
import { IconPause, IconPlay, IconReset } from "./Icons";
import { CropOverlay, VideoBound } from "./CropOverlay";
import { VideoSelectionOverlay } from "./VideoSelectionOverlay";
import { GradeMaskOverlay } from "./adjust/GradeMaskOverlay";
import { GradeRenderer } from "../lib/gradeRenderer";
import { gradeIsActive, normalizeGradeCached } from "../lib/colorGrade";
import { registerPreviewVideo, unregisterPreviewVideo } from "../lib/previewVideos";
import { reportBrokenPreviewCopy } from "../lib/previewCopy";
import { resolveGradeAt } from "../lib/adjustLayers";
import { useGradeUi } from "../lib/gradeUi";

const PREVIEW_FALLBACK_MAX = 540;
const SEEK_DRIFT_PLAY = 0.15;
const SEEK_DRIFT_PAUSE = 0.05;

/**
 * Real length (seconds) of each preview file, learned when it loads. A preview
 * proxy shorter than the time being shown (e.g. a "head" proxy that only covers
 * the start, or a leftover one from an older build) must fall back to the
 * original file, or the preview freezes / goes black past its end.
 */
const previewFileDuration = new Map<string, number>();

type VideoDrag = {
  id: string;
  originX: number;
  originY: number;
  startPosX: number;
  startPosY: number;
  snap: SnapCtx | null;
};

/**
 * Magnet for dragging on the preview: the dragged item's edges / center
 * snap to the frame's edges / center and to other visible items (fractions
 * of the frame). Alt while dragging = no snapping.
 */
type SnapCtx = { l: number; t: number; w: number; h: number; xs: number[]; ys: number[] };
type SnapGuides = { v: number[]; h: number[] };
const SNAP_PX = 8;

function snapAxis(start: number, size: number, delta: number, targets: number[], thr: number) {
  const pos = start + delta;
  let best: { d: number; t: number } | null = null;
  for (const p of [pos, pos + size / 2, pos + size]) {
    for (const t of targets) {
      const d = t - p;
      if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, t };
    }
  }
  return best ? { delta: delta + best.d, guide: best.t } : { delta, guide: null as number | null };
}

/** Snap a move of (dx, dy) frame fractions; returns the snapped move + guide lines. */
function snapMove(ctx: SnapCtx, dx: number, dy: number, thrX: number, thrY: number) {
  const sx = snapAxis(ctx.l, ctx.w, dx, ctx.xs, thrX);
  const sy = snapAxis(ctx.t, ctx.h, dy, ctx.ys, thrY);
  return {
    dx: sx.delta,
    dy: sy.delta,
    guides: {
      v: sx.guide === null ? [] : [sx.guide],
      h: sy.guide === null ? [] : [sy.guide],
    } as SnapGuides,
  };
}

type DrawnRect = {
  id: string;
  /** Canvas pixels */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Normalized 0–1 of composition */
  nx: number;
  ny: number;
  nw: number;
  nh: number;
};

function fadeMultiplier(
  localT: number,
  duration: number,
  fadeIn: number,
  fadeOut: number,
) {
  let m = 1;
  const fi = Math.max(0, fadeIn || 0);
  const fo = Math.max(0, fadeOut || 0);
  if (fi > 0 && localT < fi) m = Math.min(m, localT / fi);
  if (fo > 0 && localT > duration - fo) {
    m = Math.min(m, Math.max(0, (duration - localT) / fo));
  }
  return Math.max(0, Math.min(1, m));
}

function lerp(
  keys: { time: number; value: number }[],
  t: number,
  fallback: number,
) {
  if (!keys.length) return fallback;
  const sorted = [...keys].sort((a, b) => a.time - b.time);
  if (t <= sorted[0].time) return sorted[0].value;
  if (t >= sorted[sorted.length - 1].time) return sorted[sorted.length - 1].value;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (t >= a.time && t <= b.time) {
      const u = (t - a.time) / Math.max(1e-6, b.time - a.time);
      return a.value + (b.value - a.value) * u;
    }
  }
  return fallback;
}

function formatTime(t: number) {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

function contentEnd() {
  const clips = useEditorStore.getState().clips;
  if (!clips.length) return 10;
  return Math.max(
    0.1,
    clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0),
  );
}

function textCss(text: TextStyle, frameH: number, projectH: number): CSSProperties {
  const scale = frameH > 0 ? frameH / Math.max(1, projectH) : 1;
  const fontPx = Math.max(8, text.fontSize * scale);
  const stroke = text.strokeWidth * scale;
  const shadowX = text.shadowOffsetX * scale;
  const shadowY = text.shadowOffsetY * scale;
  const shadowBlur = text.shadowBlur * scale;
  const bg =
    text.backgroundOpacity > 0.01
      ? hexToRgba(text.backgroundColor, text.backgroundOpacity)
      : "transparent";

  return {
    left: `${text.x * 100}%`,
    top: `${text.y * 100}%`,
    transform: `translate(-50%, -50%) rotate(${text.rotation}deg)`,
    fontFamily: `"${text.fontFamily}", "Segoe UI Emoji", "Apple Color Emoji", sans-serif`,
    fontSize: `${fontPx}px`,
    fontWeight: text.bold ? 700 : 400,
    fontStyle: text.italic ? "italic" : "normal",
    color: text.color,
    opacity: text.opacity,
    textAlign: text.align,
    letterSpacing: `${text.letterSpacing * scale}px`,
    lineHeight: text.lineHeight,
    background: bg,
    borderRadius: bg !== "transparent" ? 6 : 0,
    WebkitTextStroke:
      stroke > 0 ? `${stroke}px ${text.strokeColor}` : undefined,
    textShadow:
      text.shadowBlur > 0 || text.shadowOffsetX || text.shadowOffsetY
        ? `${shadowX}px ${shadowY}px ${shadowBlur}px ${text.shadowColor}`
        : "none",
    paintOrder: "stroke fill",
  };
}

function hexToRgba(color: string, alpha: number) {
  if (color.startsWith("rgba") || color.startsWith("rgb")) {
    return color;
  }
  const hex = color.replace("#", "");
  const full =
    hex.length === 3
      ? hex
          .split("")
          .map((c) => c + c)
          .join("")
      : hex.padEnd(6, "0").slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  return `rgba(${r},${g},${b},${alpha})`;
}

type TextDrag =
  | {
      mode: "move";
      id: string;
      originX: number;
      originY: number;
      startTX: number;
      startTY: number;
      snap: SnapCtx | null;
    }
  | {
      mode: "rotate";
      id: string;
      centerX: number;
      centerY: number;
      startAngle: number;
      originRotation: number;
    };

/** Media time of the frame last put on screen, per element (scrub pacing). */
const shownFrameAt = new WeakMap<HTMLVideoElement, number>();
const unshownSince = new WeakMap<HTMLVideoElement, number>();

export function PreviewPlayer() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoLayerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  /**
   * Set while a video re-seeks during playback (after a jump, or when it fell
   * behind). The clock waits for the seek instead of running ahead, otherwise
   * the video lands behind the clock, seeks again, and never catches up.
   */
  const seekHoldRef = useRef<{ id: string; since: number } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [frameSize, setFrameSize] = useState({ w: 0, h: 0 });
  const [textDrag, setTextDrag] = useState<TextDrag | null>(null);
  const [videoDrag, setVideoDrag] = useState<VideoDrag | null>(null);
  const [snapGuides, setSnapGuides] = useState<SnapGuides | null>(null);
  const [boardZoom, setBoardZoom] = useState(1);
  const [boardPan, setBoardPan] = useState({ x: 0, y: 0 });
  const [boardDragging, setBoardDragging] = useState(false);
  const boardDragRef = useRef<{
    originX: number;
    originY: number;
    startX: number;
    startY: number;
  } | null>(null);
  const [selectedBound, setSelectedBound] = useState<VideoBound | null>(null);
  /** Rect of the video the Adjust-tab mask handles are drawn over. */
  const [gradeBound, setGradeBound] = useState<VideoBound | null>(null);
  const lastGradeBoundKeyRef = useRef("");
  const drawnRectsRef = useRef<DrawnRect[]>([]);
  const lastBoundKeyRef = useRef("");
  const lastBoundSetAtRef = useRef(0);
  const paintDirtyRef = useRef(true);
  /**
   * Live drag: while dragging on the preview, the item follows the mouse
   * straight from here (no store update per mouse event, which re-rendered
   * the whole editor and made the item lag). Committed to the store on release.
   */
  const liveDragRef = useRef<{ id: string; posX: number; posY: number } | null>(null);
  const liveTextRef = useRef<{ id: string; x?: number; y?: number; rotation?: number } | null>(null);
  const guidesKeyRef = useRef("");
  /** Wakes the preview loop from idle sleep (set by the loop effect). */
  const wakePreviewRef = useRef<() => void>(() => undefined);
  const {
    clips,
    playhead,
    setPlayhead,
    isPlaying,
    setPlaying,
    projectWidth,
    projectHeight,
    selectedClipId,
    selectClip,
    updateClip,
    updateSelectedEffects,
    pushHistory,
    aspect,
    setAspect,
    cropEditing,
    boardPanMode,
  } = useEditorStore();

  const tracks = useEditorStore((s) => s.tracks);
  // Trim-edge drag shows that edge's frame without moving the playhead.
  const previewTime = useEditorStore((s) => s.previewTime);
  const shownT = previewTime ?? playhead;
  const aspectOrder = ["16:9", "9:16", "1:1", "4:5", "3:4", "2:3", "4:3", "21:9"] as const;

  const activeVideoClips = useMemo(
    () =>
      clips
        .filter((c) => {
          if (c.trackKind !== "video") return false;
          if (shownT < c.start || shownT >= c.start + c.duration) return false;
          const track = tracks.find((t) => t.index === c.trackIndex);
          return !track?.hidden;
        })
        .sort((a, b) => a.trackIndex - b.trackIndex),
    [clips, shownT, tracks],
  );

  const activeTextClips = useMemo(
    () =>
      clips
        .filter((c) => {
          if (!isTextClip(c)) return false;
          if (shownT < c.start || shownT >= c.start + c.duration) return false;
          const track = tracks.find((t) => t.index === c.trackIndex);
          return !track?.hidden;
        })
        .sort((a, b) => a.trackIndex - b.trackIndex),
    [clips, shownT, tracks],
  );

  const dur = contentEnd();

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const cr = entries[0]?.contentRect;
      if (!cr) return;
      setFrameSize({ w: cr.width, h: cr.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!isPlaying) return;
    let raf = 0;
    let last = performance.now();
    let lastStore = 0;
    let t = useEditorStore.getState().playhead;
    // Last value this loop wrote to the store: any other value means someone
    // seeked (ruler click, keyframe jump…) while playing — continue from there.
    let written = t;
    setLivePlayhead(t);
    const tick = (now: number) => {
      const dt = Math.min(0.08, (now - last) / 1000);
      last = now;
      const state = useEditorStore.getState();
      const end = contentEnd();
      if (state.playhead !== written) {
        t = state.playhead;
        written = t;
        lastStore = now;
      }
      if (!seekHoldRef.current) t = t + dt;
      if (t >= end) {
        state.setPlaying(false);
        state.setPlayhead(end - 0.01);
        return;
      }
      // Smooth needle every frame; store rarely (Timeline ignores playhead via useShallow)
      setLivePlayhead(t);
      if (now - lastStore > 200) {
        lastStore = now;
        written = t;
        useEditorStore.setState({ playhead: t });
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      // Write the final time back only if nothing else moved the playhead
      // meanwhile. This cleanup runs a moment AFTER pause, so "pause + jump"
      // (ruler click, ↺, arrow keys) used to be overwritten by this stale time
      // and the playhead snapped back to where playback had been.
      if (useEditorStore.getState().playhead === written) {
        useEditorStore.getState().setPlayhead(t);
      }
    };
  }, [isPlaying]);

  const showGuides = (g: SnapGuides | null) => {
    const key = g ? `${g.v.join(",")}|${g.h.join(",")}` : "";
    if (key === guidesKeyRef.current) return;
    guidesKeyRef.current = key;
    setSnapGuides(g && (g.v.length || g.h.length) ? g : null);
  };

  useEffect(() => {
    if (!textDrag) return;
    const textEl = () =>
      frameRef.current?.querySelector<HTMLElement>(
        `.preview-text-item[data-clip-id="${CSS.escape(textDrag.id)}"]`,
      ) || null;
    const baseText = () =>
      useEditorStore.getState().clips.find((c) => c.id === textDrag.id)?.text ||
      DEFAULT_TEXT();
    // Measured once per drag (re-measuring on every mouse move forces layout).
    const rect0 = frameRef.current?.getBoundingClientRect() ?? null;
    const onMove = (e: MouseEvent) => {
      const rect = rect0;
      if (!rect) return;
      if (textDrag.mode === "move") {
        let dx = (e.clientX - textDrag.originX) / Math.max(1, rect.width);
        let dy = (e.clientY - textDrag.originY) / Math.max(1, rect.height);
        if (textDrag.snap && !e.altKey && useEditorStore.getState().magnetEnabled) {
          const r = snapMove(textDrag.snap, dx, dy, SNAP_PX / Math.max(1, rect.width), SNAP_PX / Math.max(1, rect.height));
          dx = r.dx;
          dy = r.dy;
          showGuides(r.guides);
        } else {
          showGuides(null);
        }
        const x = Math.min(1, Math.max(0, textDrag.startTX + dx));
        const y = Math.min(1, Math.max(0, textDrag.startTY + dy));
        liveTextRef.current = { ...liveTextRef.current, id: textDrag.id, x, y };
        const el = textEl();
        if (el) {
          el.style.left = `${x * 100}%`;
          el.style.top = `${y * 100}%`;
        }
        return;
      }
      const angle = Math.atan2(
        e.clientY - textDrag.centerY,
        e.clientX - textDrag.centerX,
      );
      let deg =
        textDrag.originRotation +
        ((angle - textDrag.startAngle) * 180) / Math.PI;
      while (deg > 180) deg -= 360;
      while (deg < -180) deg += 360;
      const rotation = Math.round(deg);
      liveTextRef.current = { ...liveTextRef.current, id: textDrag.id, rotation };
      const el = textEl();
      if (el) el.style.transform = `translate(-50%, -50%) rotate(${rotation}deg)`;
    };
    const onUp = () => {
      const live = liveTextRef.current;
      liveTextRef.current = null;
      if (live && live.id === textDrag.id) {
        const { id: _id, ...patch } = live;
        void _id;
        updateClip(textDrag.id, { text: { ...baseText(), ...patch } });
      }
      setTextDrag(null);
      showGuides(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [textDrag, updateClip]);

  useEffect(() => {
    if (!videoDrag) return;
    const rect0 = frameRef.current?.getBoundingClientRect() ?? null;
    const onMove = (e: MouseEvent) => {
      const rect = rect0;
      if (!rect) return;
      let dx = (e.clientX - videoDrag.originX) / Math.max(1, rect.width);
      let dy = (e.clientY - videoDrag.originY) / Math.max(1, rect.height);
      if (videoDrag.snap && !e.altKey && useEditorStore.getState().magnetEnabled) {
        const r = snapMove(videoDrag.snap, dx, dy, SNAP_PX / Math.max(1, rect.width), SNAP_PX / Math.max(1, rect.height));
        dx = r.dx;
        dy = r.dy;
        showGuides(r.guides);
      } else {
        showGuides(null);
      }
      const posX = Math.min(1, Math.max(-1, videoDrag.startPosX + dx));
      const posY = Math.min(1, Math.max(-1, videoDrag.startPosY + dy));
      // Drawn on the next animation frame by the preview loop.
      liveDragRef.current = { id: videoDrag.id, posX, posY };
      wakePreviewRef.current();
    };
    const onUp = () => {
      const live = liveDragRef.current;
      if (live && live.id === videoDrag.id) {
        selectClip(videoDrag.id);
        updateSelectedEffects({ posX: live.posX, posY: live.posY }, { primaryOnly: true });
      }
      liveDragRef.current = null;
      setVideoDrag(null);
      showGuides(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [videoDrag, selectClip, updateSelectedEffects]);

  /** Hand-tool pan, or momentary right-click hold (does not toggle boardPanMode). */
  function beginBoardPan(e: React.MouseEvent, force = false) {
    if (!force && !boardPanMode) return;
    e.preventDefault();
    e.stopPropagation();
    setBoardDragging(true);
    boardDragRef.current = {
      originX: e.clientX,
      originY: e.clientY,
      startX: boardPan.x,
      startY: boardPan.y,
    };
  }

  useEffect(() => {
    if (!boardDragging) return;
    const onMove = (e: MouseEvent) => {
      const d = boardDragRef.current;
      if (!d) return;
      setBoardPan({
        x: d.startX + (e.clientX - d.originX),
        y: d.startY + (e.clientY - d.originY),
      });
    };
    const onUp = () => {
      setBoardDragging(false);
      boardDragRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [boardDragging]);

  function beginVideoDrag(e: React.MouseEvent) {
    // Right-click hold = temporary hand pan (toolbar Hand stays as-is)
    if (e.button === 2) {
      beginBoardPan(e, true);
      return;
    }
    if (boardPanMode) {
      beginBoardPan(e);
      return;
    }
    if (cropEditing) return;
    if ((e.target as HTMLElement).closest(".preview-text-item, .crop-overlay")) {
      return;
    }
    const frame = frameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    // Drawn rects are in the frame's own (unzoomed) CSS px; the board can be
    // zoomed with the mouse wheel, so convert from screen px first.
    const cx = (e.clientX - rect.left) * (frame.clientWidth / Math.max(1, rect.width));
    const cy = (e.clientY - rect.top) * (frame.clientHeight / Math.max(1, rect.height));
    const hit = [...drawnRectsRef.current].reverse().find(
      (r) => cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h,
    );
    if (!hit) return;
    const state = useEditorStore.getState();
    const clip = state.clips.find((c) => c.id === hit.id);
    if (!clip) return;
    if (state.isClipLocked(clip.id)) {
      state.setStatus("Track is locked");
      return;
    }
    e.preventDefault();
    setPlaying(false);
    selectClip(clip.id);
    pushHistory();
    const localT = state.playhead - clip.start;
    const posX = lerp(
      clip.effects.posXKeyframes || [],
      localT,
      clip.effects.posX ?? 0,
    );
    const posY = lerp(
      clip.effects.posYKeyframes || [],
      localT,
      clip.effects.posY ?? 0,
    );
    const fw = Math.max(1, frame.clientWidth);
    const fh = Math.max(1, frame.clientHeight);
    setVideoDrag({
      id: clip.id,
      originX: e.clientX,
      originY: e.clientY,
      startPosX: posX,
      startPosY: posY,
      snap: buildSnapCtx(clip.id, { l: hit.x / fw, t: hit.y / fh, w: hit.w / fw, h: hit.h / fh }),
    });
  }

  useEffect(() => {
    let raf = 0;
    let cancelled = false;
    const urlCache = new Map<string, string>();
    const baseRotRef = new Map<string, number>();
    const srcPathRef = new Map<string, string>();
    // Adjust-tab colour grading: one WebGL canvas per graded clip (LRU).
    const gradeRenderers = new Map<string, GradeRenderer>();
    // Vignette overlays (same cos^4 falloff as FFmpeg's vignette on export).
    const vignetteEls = new Map<string, HTMLDivElement>();
    const vignetteCss = new Map<string, string | null>();
    let gradeGlFailed = false;
    const MAX_GRADE_RENDERERS = 6;

    // Blur background: a tiny canvas painted from the clip's own <video>
    // (CSS-blurred). It used to be a second full-resolution <video> per clip,
    // i.e. every 4K frame was decoded twice.
    const blurCanvases = new Map<string, HTMLCanvasElement>();
    const ensureBlurCanvas = (clipId: string, W: number, H: number) => {
      let c = blurCanvases.get(clipId);
      if (!c) {
        c = document.createElement("canvas");
        c.dataset.blurFor = clipId;
        c.style.cssText =
          "position:absolute;left:0;top:0;width:100%;height:100%;z-index:1;pointer-events:none;filter:blur(16px) brightness(0.55);display:none;";
        blurCanvases.set(clipId, c);
      }
      const cw = 128;
      const ch = Math.max(16, Math.round((cw * H) / Math.max(1, W)));
      if (c.width !== cw || c.height !== ch) {
        c.width = cw;
        c.height = ch;
      }
      if (videoLayerRef.current && c.parentElement !== videoLayerRef.current) {
        videoLayerRef.current.appendChild(c);
      }
      return c;
    };

    // Players for clips that are off screen are released after a while:
    // each one keeps decoded frames in memory (4K frames are ~12 MB each).
    const lastUsedAt = new Map<string, number>();
    const releaseVideo = (id: string) => {
      const v = videoRefs.current.get(id);
      if (v) {
        try {
          v.pause();
          v.removeAttribute("src");
          v.load();
          v.remove();
        } catch {
          /* ignore */
        }
      }
      videoRefs.current.delete(id);
      srcPathRef.delete(id);
      lastUsedAt.delete(id);
      unregisterPreviewVideo(id, v);
      const bc = blurCanvases.get(id);
      if (bc) {
        bc.remove();
        blurCanvases.delete(id);
      }
    };

    // A preview file (proxy head) that ends before the media does: use the
    // original past its end. A full-length preview copy must NOT trip this in
    // its last 0.25 s (it used to swap to the 4K original at every clip end).
    const previewTooShort = (src: string, mediaT: number, mediaDur?: number) => {
      const pd = previewFileDuration.get(src);
      if (pd === undefined) return false;
      if (mediaDur && pd >= mediaDur - 0.5) return false;
      return mediaT > pd - 0.25;
    };

    // Watchdog: a player that stays without a picture (decoder failed / lost)
    // is rebuilt instead of staying black until the app is reloaded.
    const notReadySince = new Map<string, number>();
    const rebuilds = new Map<string, { n: number; at: number }>();
    const tryRebuild = (id: string, now: number) => {
      const r = rebuilds.get(id) || { n: 0, at: 0 };
      if (now - r.at > 60000) r.n = 0;
      if (r.n >= 3) return false;
      rebuilds.set(id, { n: r.n + 1, at: now });
      notReadySince.delete(id);
      releaseVideo(id);
      paintDirtyRef.current = true;
      return true;
    };

    const ensureVideo = async (clipId: string, srcPath: string) => {
      let url = urlCache.get(srcPath);
      if (!url) {
        url = await resolveMediaUrl(srcPath);
        urlCache.set(srcPath, url);
      }
      let video = videoRefs.current.get(clipId);
      if (!video || srcPathRef.get(clipId) !== srcPath) {
        if (video) {
          try {
            video.pause();
            video.removeAttribute("src");
            video.load();
            video.remove();
          } catch {
            /* ignore */
          }
        }
        video = document.createElement("video");
        video.playsInline = true;
        video.preload = "auto";
        video.muted = true;
        video.crossOrigin = "anonymous";
        video.dataset.clipId = clipId;
        video.style.cssText =
          "position:absolute;left:50%;top:50%;width:100%;height:100%;object-fit:contain;transform-origin:center center;will-change:transform,opacity,filter;pointer-events:none;display:none;";
        const bump = () => {
          setPreviewError(null);
          paintDirtyRef.current = true;
          gradeRenderers.get(clipId)?.markDirty();
          wakePreviewRef.current();
        };
        video.addEventListener("loadedmetadata", () => {
          if (video && Number.isFinite(video.duration) && video.duration > 0) {
            previewFileDuration.set(srcPath, video.duration);
          }
          bump();
          const st = useEditorStore.getState();
          const realId = clipId.replace(/__scrub$/, "");
          const clip = st.clips.find((c) => c.id === realId);
          const media = clip
            ? st.media.find((m) => m.id === clip.mediaId)
            : undefined;
          const displayW = media?.width || 0;
          const displayH = media?.height || 0;
          const probeRot = media?.rotation ?? 0;
          if (
            video &&
            video.videoWidth > 0 &&
            video.videoHeight > 0 &&
            displayW > 0 &&
            displayH > 0
          ) {
            const elemSign = Math.sign(video.videoWidth - video.videoHeight);
            const displaySign = Math.sign(displayW - displayH);
            if (
              elemSign !== 0 &&
              displaySign !== 0 &&
              elemSign !== displaySign &&
              Math.abs(probeRot) >= 80
            ) {
              baseRotRef.set(clipId, -probeRot);
            } else {
              baseRotRef.set(clipId, 0);
            }
          }
        });
        video.addEventListener("loadeddata", bump);
        video.addEventListener("seeked", bump);
        video.onerror = () => {
          // Damaged smooth-preview copy: switch back to the original + rebuild.
          if (reportBrokenPreviewCopy(srcPath)) return;
          setPreviewError(
            `Cannot decode preview: ${srcPath.split(/[/\\]/).pop()}`,
          );
        };
        video.src = url;
        if (!clipId.endsWith("__scrub")) registerPreviewVideo(clipId, video);
        srcPathRef.set(clipId, srcPath);
        videoRefs.current.set(clipId, video);
        videoLayerRef.current?.appendChild(video);
      } else if (
        videoLayerRef.current &&
        video.parentElement !== videoLayerRef.current
      ) {
        videoLayerRef.current.appendChild(video);
      }
      return video;
    };

    const renderFrame = async () => {
      if (cancelled) return;
      const now = performance.now();
      const state = useEditorStore.getState();
      const playing = state.isPlaying;
      // Prefer live clock during playback so A/V stays smooth while store is throttled
      const ph = playing ? getLivePlayhead() : (state.previewTime ?? state.playhead);
      const frame = frameRef.current;
      const W = Math.max(1, frame?.clientWidth || 1);
      const H = Math.max(1, frame?.clientHeight || 1);

      const active = state.clips
        .filter((c) => {
          if (c.trackKind !== "video") return false;
          if (ph < c.start || ph >= c.start + c.duration) return false;
          const track = state.tracks.find((t) => t.index === c.trackIndex);
          return !track?.hidden;
        })
        .sort((a, b) => b.trackIndex - a.trackIndex);

      const audibleId =
        active.find((c) => {
          const track = state.tracks.find((t) => t.index === c.trackIndex);
          if (track?.muted) return false;
          if (!c.hasAudio) return false;
          return (c.effects.volume ?? 1) > 0.01;
        })?.id ?? null;

      const activeIds = new Set(active.map((c) => c.id));
      // Audio-track clips (music, voice-over, extracted audio).
      syncPreviewAudio({
        clips: state.clips,
        tracks: state.tracks,
        media: state.media,
        playhead: ph,
        playing: playing && !seekHoldRef.current,
      });
      const h = seekHoldRef.current;
      if (h && (!playing || !activeIds.has(h.id) || now - h.since > 2000)) seekHoldRef.current = null;
      const blurKeep = new Set<string>();
      const vignetteKeep = new Set<string>();
      const drawn: DrawnRect[] = [];
      const bottomVideoIndex = active.length
        ? Math.max(...active.map((c) => c.trackIndex))
        : -1;

      for (const [id, video] of videoRefs.current) {
        const mainId = id.replace(/__(blur|scrub)$/, "");
        if (!activeIds.has(mainId)) {
          if (!video.paused) video.pause();
          video.style.display = "none";
          video.muted = true;
        }
      }

      for (const [id, r] of gradeRenderers) {
        if (!activeIds.has(id)) r.canvas.style.display = "none";
      }

      // Clear fallback canvas each frame
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }

      for (const clip of active) {
        const track = state.tracks.find((t) => t.index === clip.trackIndex);
        const mediaItem = state.media.find((m) => m.id === clip.mediaId);
        const original = clip.mediaPath || mediaItem?.path || "";
        let src = clip.previewPath || mediaItem?.previewPath || original;
        if (!src) continue;

        const speed = Math.max(0.05, clip.effects.speed || 1);
        const mediaT = isStillClip(clip)
          ? Math.min(0.04, Math.max(0, clip.inPoint))
          : Math.min(
              clip.outPoint - 0.001,
              Math.max(
                clip.inPoint,
                clip.inPoint + Math.max(0, ph - clip.start) * speed,
              ),
            );
        if (
          original &&
          src !== original &&
          ((/_head\.mp4$/i.test(src) && mediaT > 58) ||
            previewTooShort(src, mediaT, mediaItem?.duration))
        ) {
          src = original;
        }

        // Scrubbing (playhead / trim-edge drag): show the light scrub copy,
        // which seeks in a few ms instead of 120–260 ms. After the drag it
        // stays on screen until the original has decoded the same frame, so
        // the hand-back never flashes.
        const scrubKey = `${clip.id}__scrub`;
        const scrubSrc = mediaItem?.scrubPath;
        let useScrub = false;
        if (scrubSrc && !playing && !isStillClip(clip)) {
          if (state.scrubbing) {
            useScrub = true;
          } else {
            const sv = videoRefs.current.get(scrubKey);
            const mv = videoRefs.current.get(clip.id);
            const mainReady =
              !!mv &&
              !mv.seeking &&
              mv.readyState >= 2 &&
              Math.abs((mv.currentTime || 0) - mediaT) < 0.06;
            if (sv && sv.readyState >= 2 && !mainReady) {
              useScrub = true;
              if (mv && !mv.seeking && mv.readyState >= 1 && Math.abs((mv.currentTime || 0) - mediaT) >= 0.06) {
                try {
                  mv.currentTime = mediaT;
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }
        const key = useScrub ? scrubKey : clip.id;
        const video = await ensureVideo(key, useScrub ? scrubSrc! : src);
        if (cancelled) return;
        lastUsedAt.set(key, now);
        {
          const other = videoRefs.current.get(useScrub ? clip.id : scrubKey);
          if (other && other !== video) {
            other.style.display = "none";
            if (!other.paused) other.pause();
            other.muted = true;
            lastUsedAt.set(useScrub ? clip.id : scrubKey, now);
          }
        }
        if (video.error || (video.readyState < 2 && !video.seeking)) {
          const since = notReadySince.get(key) ?? now;
          notReadySince.set(key, since);
          if (video.error || now - since > 4000) {
            if (tryRebuild(key, now)) continue;
          }
        } else {
          notReadySince.delete(key);
          if (rebuilds.has(clip.id) && now - (rebuilds.get(clip.id)?.at ?? 0) > 60000) rebuilds.delete(clip.id);
        }

        const fx = clip.effects;
        const localT = ph - clip.start;
        const scale = lerp(fx.scaleKeyframes || [], localT, fx.scale);
        const userRot = lerp(
          fx.rotationKeyframes || [],
          localT,
          fx.rotation,
        );
        const live = liveDragRef.current;
        const posX =
          live && live.id === clip.id
            ? live.posX
            : lerp(fx.posXKeyframes || [], localT, fx.posX ?? 0);
        const posY =
          live && live.id === clip.id
            ? live.posY
            : lerp(fx.posYKeyframes || [], localT, fx.posY ?? 0);
        // Animation tab (In / Out / Combo): same formulas as the export.
        const anim = clipAnimAt(fx, localT, clip.duration);
        const opacity =
          lerp(fx.opacityKeyframes, localT, fx.opacity) *
          fadeMultiplier(
            localT,
            clip.duration,
            fx.fadeIn || 0,
            fx.fadeOut || 0,
          ) *
          (anim ? anim.a : 1);

        const hiddenFx = new Set(
          state.tracks
            .filter((t) => t.hidden && t.kind === "fx")
            .map((t) => t.index),
        );
        const fxLayer = activeFxClipAt(state.clips, ph, hiddenFx);
        const maskLayer = activeMaskClipAt(state.clips, ph, hiddenFx);
        const lookId = fxLayer?.effects?.effect || fx.effect || "none";
        const lookFx = fxLayer?.effects
          ? {
              ...fx,
              ...fxLayer.effects,
              scale: fx.scale,
              rotation: fx.rotation,
            }
          : fx;
        const maskFx =
          maskLayer?.effects?.maskEnabled ||
          maskLayer?.effects?.effect === "mask"
            ? maskLayer.effects
            : fx.maskEnabled
              ? fx
              : null;

        const needsCanvas = !!(fx.removeBg || lookFx.removeBg);
        const baseRot = baseRotRef.get(useScrub ? scrubKey : clip.id) || 0;
        const totalRot = baseRot + userRot;

        let audioGain = Math.max(0, Math.min(VOLUME_MAX, fx.volume ?? 1));
        if (!clip.hasAudio) audioGain = 0;
        const afi = fx.audioFadeIn || 0;
        const afo = fx.audioFadeOut || 0;
        if (afi > 0 && localT < afi) audioGain *= localT / afi;
        if (afo > 0 && localT > clip.duration - afo) {
          audioGain *= Math.max(0, (clip.duration - localT) / afo);
        }
        const videoAudible =
          !!clip.hasAudio &&
          !track?.muted &&
          clip.id === audibleId &&
          audioGain >= 0.01;
        video.muted = !videoAudible;
        setElementGain(video, videoAudible ? audioGain : 0);

        const local =
          video.duration > 0 && Number.isFinite(video.duration)
            ? Math.min(mediaT, Math.max(0, video.duration - 0.02))
            : mediaT;
        // The element must play at the clip speed: at 1x it fell behind a 2x
        // clip every frame, so the drift check below re-seeked (and paused for
        // the seek) over and over -> stutter. Chromium allows 1/16x..16x.
        const rate = isStillClip(clip) ? 1 : Math.min(16, Math.max(0.0625, speed));
        if (Math.abs(video.playbackRate - rate) > 0.001) {
          try {
            video.playbackRate = rate;
          } catch {
            /* ignore */
          }
        }
        const drift = Math.abs((video.currentTime || 0) - local);
        // Media seconds pass `rate` times faster, so allow proportionally more.
        const driftLimit = playing ? SEEK_DRIFT_PLAY * Math.max(1, rate) : SEEK_DRIFT_PAUSE;
        // Scrubbing (playhead / trim-edge drag): a finished seek's frame must
        // be put on screen BEFORE the next seek starts. Seeking again right
        // away dropped readyState below 2, so the (grade) canvas never drew
        // and the preview only changed when the drag stopped.
        let frameUnshown =
          !playing && video.readyState >= 2 && shownFrameAt.get(video) !== video.currentTime;
        if (frameUnshown) {
          // Safety: never hold a seek more than ~120 ms (a layer that isn't
          // drawn this frame must not freeze the preview).
          const since = unshownSince.get(video);
          if (since === undefined) unshownSince.set(video, now);
          else if (now - since > 120) frameUnshown = false;
        } else {
          unshownSince.delete(video);
        }
        if (!video.seeking && video.readyState >= 1 && drift > driftLimit && !frameUnshown) {
          try {
            video.currentTime = local;
            if (playing && !isStillClip(clip)) seekHoldRef.current = { id: clip.id, since: now };
          } catch {
            /* ignore */
          }
        }
        const hold = seekHoldRef.current;
        if (hold && hold.id === clip.id) {
          // Release once the frame at the target is decoded (or after 2 s).
          if ((!video.seeking && video.readyState >= 2) || now - hold.since > 2000) {
            seekHoldRef.current = null;
          }
        }
        if (isStillClip(clip) || !playing || seekHoldRef.current) {
          if (!video.paused) video.pause();
        } else if (video.paused) {
          void video.play().catch(() => undefined);
        }

        const vw = video.videoWidth || mediaItem?.width || 1;
        const vh = video.videoHeight || mediaItem?.height || 1;
        const fit = Math.min(W / vw, H / vh);
        const dw = vw * fit;
        const dh = vh * fit;
        const dx = (W - dw) / 2 + posX * W;
        const dy = (H - dh) / 2 + posY * H;
        const sx = (fx.mirrorH ? -1 : 1) * scale;
        const sy = (fx.mirrorV ? -1 : 1) * scale;

        // CapCut Blur: cover-fill behind letterboxed video (GPU CSS, no canvas)
        const wantBlur =
          !!state.backgroundBlur &&
          clip.trackIndex === bottomVideoIndex &&
          !needsCanvas &&
          (dw < W - 2 || dh < H - 2);
        if (wantBlur) {
          const bc = ensureBlurCanvas(clip.id, W, H);
          blurKeep.add(clip.id);
          if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
            const bctx = bc.getContext("2d");
            if (bctx) {
              // cover-fit, like object-fit: cover
              const k = Math.max(bc.width / video.videoWidth, bc.height / video.videoHeight);
              const bw2 = video.videoWidth * k;
              const bh2 = video.videoHeight * k;
              try {
                bctx.drawImage(video, (bc.width - bw2) / 2, (bc.height - bh2) / 2, bw2, bh2);
              } catch {
                /* frame not ready */
              }
            }
          }
          bc.style.display = "block";
        }

        if (!needsCanvas) {
          video.style.display = "block";
          video.style.zIndex = String(1000 - clip.trackIndex);
          video.style.left = `${(dx / W + (anim ? anim.x : 0)) * 100}%`;
          video.style.top = `${(dy / H + (anim ? anim.y : 0)) * 100}%`;
          video.style.width = `${(dw / W) * 100}%`;
          video.style.height = `${(dh / H) * 100}%`;
          video.style.objectFit = "fill";
          video.style.opacity = String(opacity);
          video.style.filter =
            cssFilterForEffect(lookId, lookFx) +
            (anim && Math.abs(anim.b - 1) > 0.001
              ? ` brightness(${anim.b.toFixed(3)})`
              : "");
          video.style.mixBlendMode =
            fx.blendMode && fx.blendMode !== "normal"
              ? fx.blendMode
              : "normal";
          video.style.transform = `${anim ? `${animCssTransform(anim)} ` : ""}rotate(${totalRot}deg) scale(${sx}, ${sy})`;
          if (maskFx) {
            const mx = (maskFx.cropX || 0) * 100;
            const my = (maskFx.cropY || 0) * 100;
            const mw = (maskFx.cropW || 1) * 100;
            const mh = (maskFx.cropH || 1) * 100;
            const shape = maskFx.maskShape || "box";
            if (shape === "circle") {
              video.style.clipPath = `ellipse(${mw / 2}% ${mh / 2}% at ${mx + mw / 2}% ${my + mh / 2}%)`;
            } else {
              video.style.clipPath = `inset(${my}% ${Math.max(0, 100 - mx - mw)}% ${Math.max(0, 100 - my - mh)}% ${mx}%${
                shape === "rounded" ? " round 12px" : ""
              })`;
            }
          } else {
            video.style.clipPath = "none";
          }

          // Adjust tab grade → draw the frame through WebGL into a canvas that
          // takes the video's exact place (same rect / transform / opacity).
          // Adjustment layers on the FX track (or a legacy per-clip grade).
          const grade = resolveGradeAt(state.clips, state.tracks, clip, ph);
          let graded = false;
          if (!gradeGlFailed && grade && gradeIsActive(grade)) {
            let r = gradeRenderers.get(clip.id);
            if (r?.isLost) {
              r.dispose();
              gradeRenderers.delete(clip.id);
              r = undefined;
            }
            if (!r) {
              try {
                r = new GradeRenderer();
                r.canvas.dataset.gradeFor = clip.id;
                r.canvas.style.cssText =
                  "position:absolute;transform-origin:center center;pointer-events:none;display:none;";
                gradeRenderers.set(clip.id, r);
              } catch (err) {
                gradeGlFailed = true;
                console.warn("[grade] WebGL2 unavailable, showing ungraded preview", err);
                setPreviewError("Colour grading preview needs WebGL2 (export still applies it)");
              }
            }
            if (r) {
              const layer = videoLayerRef.current;
              if (layer && r.canvas.parentElement !== layer) layer.appendChild(r.canvas);
              if (r.render(video, normalizeGradeCached(grade), playing)) {
                const cs = r.canvas.style;
                const vs = video.style;
                cs.zIndex = vs.zIndex;
                cs.left = vs.left;
                cs.top = vs.top;
                cs.width = vs.width;
                cs.height = vs.height;
                cs.opacity = vs.opacity;
                cs.filter = vs.filter;
                cs.mixBlendMode = vs.mixBlendMode;
                cs.transform = vs.transform;
                cs.clipPath = vs.clipPath;
                cs.display = "block";
                vs.display = "none";
                graded = true;
              }
            }
          }
          if (!graded) {
            const r = gradeRenderers.get(clip.id);
            if (r) r.canvas.style.display = "none";
          }
          if (!video.seeking && video.readyState >= 2) {
            shownFrameAt.set(video, video.currentTime);
            // Paused + target moved on: start the next seek now (this frame
            // is drawn) instead of one loop later — ~16–30 ms less per step.
            if (!playing && Math.abs(video.currentTime - local) > SEEK_DRIFT_PAUSE) {
              try {
                video.currentTime = local;
              } catch {
                /* ignore */
              }
            }
          }

          const angles = vignetteAngles(lookId, lookFx);
          if (angles.length) {
            const key = angles.map((a) => a.toFixed(4)).join("|");
            let grad = vignetteCss.get(key);
            if (grad === undefined) {
              grad = vignetteGradient(angles);
              vignetteCss.set(key, grad);
            }
            const layer = videoLayerRef.current;
            if (grad && layer) {
              let el = vignetteEls.get(clip.id);
              if (!el) {
                el = document.createElement("div");
                el.dataset.vignetteFor = clip.id;
                el.style.cssText =
                  "position:absolute;transform-origin:center center;pointer-events:none;";
                vignetteEls.set(clip.id, el);
              }
              // Must sit above the clip's video / grade canvas (same z-index,
              // later in the DOM).
              const under = graded ? gradeRenderers.get(clip.id)!.canvas : video;
              if (
                el.parentElement !== layer ||
                el.compareDocumentPosition(under) & Node.DOCUMENT_POSITION_FOLLOWING
              ) {
                layer.appendChild(el);
              }
              const vs = video.style;
              const shown = graded ? gradeRenderers.get(clip.id)!.canvas.style : vs;
              const es = el.style;
              es.zIndex = vs.zIndex;
              es.left = vs.left;
              es.top = vs.top;
              es.width = vs.width;
              es.height = vs.height;
              es.transform = vs.transform;
              es.clipPath = vs.clipPath;
              es.opacity = shown.opacity;
              if (es.backgroundImage !== grad) es.backgroundImage = grad;
              es.display = "block";
              vignetteKeep.add(clip.id);
            }
          }
        } else if (canvas && video.readyState >= 2) {
          if (!video.seeking) shownFrameAt.set(video, video.currentTime);
          video.style.display = "none";
          const gr = gradeRenderers.get(clip.id);
          if (gr) gr.canvas.style.display = "none";
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.save();
            ctx.globalAlpha = opacity;
            ctx.translate(
              canvas.width / 2 + (posX + (anim ? anim.x : 0)) * canvas.width,
              canvas.height / 2 + (posY + (anim ? anim.y : 0)) * canvas.height,
            );
            if (anim) {
              ctx.rotate((anim.r * Math.PI) / 180);
              ctx.scale(anim.sx, anim.sy);
            }
            ctx.rotate((totalRot * Math.PI) / 180);
            ctx.scale(sx, sy);
            const tw = Math.min(PREVIEW_FALLBACK_MAX, canvas.width) * (dw / W);
            const th = tw * (dh / Math.max(1, dw));
            ctx.drawImage(video, -tw / 2, -th / 2, tw, th);
            ctx.restore();
          }
        }

        const bx = dx + dw / 2 - (dw * scale) / 2;
        const by = dy + dh / 2 - (dh * scale) / 2;
        const bw = dw * scale;
        const bh = dh * scale;
        drawn.push({
          id: clip.id,
          x: bx,
          y: by,
          w: bw,
          h: bh,
          nx: bx / W,
          ny: by / H,
          nw: bw / W,
          nh: bh / H,
        });
      }

      const prerollIds = new Set<string>();
      // 4 s ahead: a jump into a big file (e.g. 1.7 GB HEVC) can wait seconds
      // for its data while the playing clip streams from the same file.
      const PREROLL_SEC = 4;
      // Pre-roll: while playing, get the NEXT clip's video element loaded and
      // parked on its first frame (paused, hidden) before the playhead reaches
      // it. Before this, the element for the piece after a split was created
      // and seeked only at the cut, so playback stalled at every cut.
      if (playing) {
        const upcoming = state.clips
          .filter(
            (c) =>
              c.trackKind === "video" &&
              !isStillClip(c) &&
              !activeIds.has(c.id) &&
              c.start > ph &&
              c.start - ph < PREROLL_SEC &&
              !state.tracks.find((t) => t.index === c.trackIndex)?.hidden,
          )
          .sort((a, b) => a.start - b.start)
          .slice(0, 2);
        for (const c of upcoming) {
          const mi = state.media.find((m) => m.id === c.mediaId);
          const orig = c.mediaPath || mi?.path || "";
          let psrc = c.previewPath || mi?.previewPath || orig;
          if (!psrc) continue;
          if (
            orig &&
            psrc !== orig &&
            ((/_head\.mp4$/i.test(psrc) && c.inPoint > 58) ||
              previewTooShort(psrc, c.inPoint, mi?.duration))
          ) {
            psrc = orig;
          }
          const r = Math.min(16, Math.max(0.0625, c.effects.speed || 1));
          lastUsedAt.set(c.id, now);
          prerollIds.add(c.id);
          for (const key of [c.id]) {
            const v = await ensureVideo(key, psrc);
            if (cancelled) return;
            if (Math.abs(v.playbackRate - r) > 0.001) {
              try {
                v.playbackRate = r;
              } catch {
                /* ignore */
              }
            }
            if (!v.paused) v.pause();
            if (v.readyState >= 1 && !v.seeking && Math.abs((v.currentTime || 0) - c.inPoint) > 0.04) {
              try {
                v.currentTime = c.inPoint;
              } catch {
                /* ignore */
              }
            }
          }
        }
      }

      for (const [id, el] of vignetteEls) {
        if (!vignetteKeep.has(id)) el.style.display = "none";
      }

      // Hide blur layers that aren't needed this frame
      for (const [id, c] of blurCanvases) {
        if (!blurKeep.has(id)) c.style.display = "none";
      }

      // Release idle players: unused for 5 s, and never more than 2 idle ones
      // (each HEVC / 4K player holds a hardware decoder; too many open ones
      // make new players fail -> black preview).
      {
        const idle = [...videoRefs.current.keys()]
          .filter((id) => {
            const main = id.replace(/__scrub$/, "");
            return !activeIds.has(main) && !prerollIds.has(main);
          })
          .map((id) => ({ id, t: lastUsedAt.get(id) ?? 0 }))
          .sort((a, b) => a.t - b.t);
        for (let i = 0; i < idle.length; i++) {
          const { id, t } = idle[i];
          // While playing, a parked player that is not needed soon is closed
          // quickly: it keeps a half-read request open on the media server,
          // which made the next clip wait (black frame) behind it.
          const maxIdle = playing ? 1500 : 5000;
          if (now - t > maxIdle || idle.length - i > (playing ? 1 : 2)) releaseVideo(id);
        }
      }

      // Keep at most a few WebGL contexts alive (browsers cap them).
      if (gradeRenderers.size > MAX_GRADE_RENDERERS) {
        const idle = [...gradeRenderers.entries()]
          .filter(([id]) => !activeIds.has(id))
          .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
        while (gradeRenderers.size > MAX_GRADE_RENDERERS && idle.length) {
          const [id, r] = idle.shift()!;
          r.dispose();
          gradeRenderers.delete(id);
        }
      }

      drawnRectsRef.current = drawn;
      {
        const me = useGradeUi.getState().maskEdit;
        const gb = me ? drawn.find((d) => d.id === me.videoClipId) || drawn[drawn.length - 1] || null : null;
        const gkey = gb ? `${gb.nx.toFixed(3)},${gb.ny.toFixed(3)},${gb.nw.toFixed(3)},${gb.nh.toFixed(3)}` : "";
        if (gkey !== lastGradeBoundKeyRef.current) {
          lastGradeBoundKeyRef.current = gkey;
          setGradeBound(gb ? { x: gb.nx, y: gb.ny, w: gb.nw, h: gb.nh } : null);
        }
      }
      const selId = state.selectedClipId;
      const sel = selId ? drawn.find((d) => d.id === selId) : null;
      const key = sel
        ? `${sel.id}:${sel.nx.toFixed(3)},${sel.ny.toFixed(3)},${sel.nw.toFixed(3)},${sel.nh.toFixed(3)}`
        : "";
      if (
        key !== lastBoundKeyRef.current &&
        (liveDragRef.current || now - lastBoundSetAtRef.current > 50)
      ) {
        lastBoundKeyRef.current = key;
        lastBoundSetAtRef.current = now;
        setSelectedBound(
          sel ? { x: sel.nx, y: sel.ny, w: sel.nw, h: sel.nh } : null,
        );
      }

    };

    // One bad frame must never stop the preview: always schedule the next one.
    let lastErrAt = 0;
    // Idle skip: when paused and nothing changed, don't touch the DOM — every
    // style write / canvas clear makes the GPU recomposite the whole preview
    // (incl. the full-frame blur) 60×/s for nothing. Keep drawing for a short
    // while after any change so async seeks / decodes still land.
    let quietFrames = 0;
    let lastFrameW = -1;
    let lastFrameH = -1;
    const QUIET_GRACE_FRAMES = 30;
    const sync = async () => {
      const fr = frameRef.current;
      const fw = fr?.clientWidth || 0;
      const fh = fr?.clientHeight || 0;
      if (fw !== lastFrameW || fh !== lastFrameH) {
        lastFrameW = fw;
        lastFrameH = fh;
        paintDirtyRef.current = true;
      }
      const busy =
        paintDirtyRef.current ||
        useEditorStore.getState().isPlaying ||
        !!liveDragRef.current ||
        !!seekHoldRef.current;
      paintDirtyRef.current = false;
      quietFrames = busy ? 0 : quietFrames + 1;
      try {
        if (quietFrames <= QUIET_GRACE_FRAMES) await renderFrame();
      } catch (err) {
        const t = performance.now();
        if (t - lastErrAt > 2000) {
          lastErrAt = t;
          console.error("[preview] frame failed", err);
          (window as unknown as { __previewFrameError?: string }).__previewFrameError =
            err instanceof Error ? `${err.message}
${err.stack}` : String(err);
        }
      }
      if (cancelled) return;
      if (quietFrames > QUIET_GRACE_FRAMES) {
        // Nothing to draw: stop driving frames (no per-vsync work for the
        // browser / GPU). Wake instantly on any change; poll for resizes.
        sleeping = true;
        sleepTimer = window.setTimeout(() => {
          sleeping = false;
          void sync();
        }, 250);
      } else {
        raf = requestAnimationFrame(() => {
          void sync();
        });
      }
    };
    let sleeping = false;
    let sleepTimer = 0;
    const wake = () => {
      if (!sleeping || cancelled) return;
      sleeping = false;
      window.clearTimeout(sleepTimer);
      raf = requestAnimationFrame(() => {
        void sync();
      });
    };
    wakePreviewRef.current = wake;

    const unsub = useEditorStore.subscribe(() => {
      paintDirtyRef.current = true;
      wake();
    });
    raf = requestAnimationFrame(() => {
      void sync();
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      window.clearTimeout(sleepTimer);
      wakePreviewRef.current = () => undefined;
      unsub();
      stopPreviewAudio();
      for (const r of gradeRenderers.values()) r.dispose();
      gradeRenderers.clear();
      for (const id of [...videoRefs.current.keys()]) releaseVideo(id);
      for (const c of blurCanvases.values()) c.remove();
      blurCanvases.clear();
    };
  }, []);

  function beginMove(e: React.MouseEvent, clip: TimelineClip) {
    e.preventDefault();
    e.stopPropagation();
    setPlaying(false);
    selectClip(clip.id);
    const state = useEditorStore.getState();
    if (state.isClipLocked(clip.id)) {
      state.setStatus("Track is locked");
      return;
    }
    const text = clip.text || DEFAULT_TEXT();
    const frame = frameRef.current;
    const item = (e.currentTarget as HTMLElement).getBoundingClientRect();
    let snap: SnapCtx | null = null;
    if (frame) {
      const fr = frame.getBoundingClientRect();
      const W = Math.max(1, fr.width);
      const H = Math.max(1, fr.height);
      snap = buildSnapCtx(clip.id, {
        l: (item.left - fr.left) / W,
        t: (item.top - fr.top) / H,
        w: item.width / W,
        h: item.height / H,
      });
    }
    setTextDrag({
      mode: "move",
      id: clip.id,
      originX: e.clientX,
      originY: e.clientY,
      startTX: text.x,
      startTY: text.y,
      snap,
    });
  }

  /** Snap targets: frame edges/center + edges/centers of the other visible items. */
  function buildSnapCtx(
    selfId: string,
    self: { l: number; t: number; w: number; h: number },
  ): SnapCtx {
    const xs = [0, 0.5, 1];
    const ys = [0, 0.5, 1];
    const frame = frameRef.current;
    if (frame) {
      const fw = Math.max(1, frame.clientWidth);
      const fh = Math.max(1, frame.clientHeight);
      for (const r of drawnRectsRef.current) {
        if (r.id === selfId) continue;
        const l = r.x / fw;
        const t = r.y / fh;
        const w = r.w / fw;
        const h = r.h / fh;
        // Full-frame layers add nothing new.
        if (w > 0.98 && h > 0.98) continue;
        xs.push(l, l + w / 2, l + w);
        ys.push(t, t + h / 2, t + h);
      }
      const fr = frame.getBoundingClientRect();
      const W = Math.max(1, fr.width);
      const H = Math.max(1, fr.height);
      frame.querySelectorAll<HTMLElement>(".preview-text-item[data-clip-id]").forEach((el) => {
        if (el.dataset.clipId === selfId) return;
        const b = el.getBoundingClientRect();
        const l = (b.left - fr.left) / W;
        const t = (b.top - fr.top) / H;
        xs.push(l, l + b.width / W / 2, l + b.width / W);
        ys.push(t, t + b.height / H / 2, t + b.height / H);
      });
    }
    return { ...self, xs, ys };
  }

  function beginRotate(e: React.MouseEvent, clip: TimelineClip) {
    e.preventDefault();
    e.stopPropagation();
    setPlaying(false);
    selectClip(clip.id);
    const state = useEditorStore.getState();
    if (state.isClipLocked(clip.id)) {
      state.setStatus("Track is locked");
      return;
    }
    const text = clip.text || DEFAULT_TEXT();
    const frame = frameRef.current;
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    const centerX = rect.left + text.x * rect.width;
    const centerY = rect.top + text.y * rect.height;
    setTextDrag({
      mode: "rotate",
      id: clip.id,
      centerX,
      centerY,
      startAngle: Math.atan2(e.clientY - centerY, e.clientX - centerX),
      originRotation: text.rotation,
    });
  }

  function toggleFullscreen() {
    const el = frameRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
      return;
    }
    void el.requestFullscreen().catch(() => {
      useEditorStore.getState().setStatus("Fullscreen not available");
    });
  }

  return (
    <section className="panel flex h-full min-h-0 flex-col overflow-hidden">
      <div className="panel-header justify-between">
        <span className="panel-title">Preview</span>
        <div className="flex min-w-0 items-center gap-2">
          <div className="timecode truncate text-[11px] text-[var(--muted)]">
            {projectWidth}×{projectHeight} · {formatTime(playhead)}
            {activeVideoClips.length === 0 && activeTextClips.length === 0
              ? " · no clip"
              : ""}
          </div>
          <button
            type="button"
            className="btn btn-ghost h-7 px-2 text-[10px]"
            title="Cycle aspect ratio"
            onClick={() => {
              const i = aspectOrder.indexOf(
                aspect as (typeof aspectOrder)[number],
              );
              const next = aspectOrder[(i + 1) % aspectOrder.length];
              setAspect(next);
            }}
          >
            Ratio {aspect}
          </button>
          <button
            type="button"
            className="btn btn-ghost h-7 px-2 text-[10px]"
            title="Fullscreen"
            onClick={() => toggleFullscreen()}
          >
            Full
          </button>
        </div>
      </div>

      <div
        className={`preview-board-viewport relative flex min-h-0 flex-1 flex-col overflow-hidden${boardPanMode ? " pan-mode" : ""}`}
        data-ctrl-wheel=""
        onWheel={(e) => {
          e.preventDefault();
          const factor = e.deltaY > 0 ? 0.9 : 1.11;
          setBoardZoom((z) =>
            Math.min(3, Math.max(0.25, Number((z * factor).toFixed(3)))),
          );
        }}
        onContextMenu={(e) => {
          e.preventDefault();
        }}
        onMouseDown={(e) => {
          if (e.button === 2) {
            beginBoardPan(e, true);
            return;
          }
          if (boardPanMode) beginBoardPan(e);
        }}
      >
        <div className="preview-board-space">
          <div
            className="preview-board-zoom"
            style={{
              transform: `translate(${boardPan.x}px, ${boardPan.y}px) scale(${boardZoom})`,
            }}
          >
            <div
              ref={frameRef}
              className="preview-stage relative border border-[var(--line)] bg-black shadow-[0_12px_40px_rgba(0,0,0,0.45)]"
              style={{
                aspectRatio: `${projectWidth / projectHeight}`,
                height: "min(62vh, 100%)",
                width: "auto",
                maxWidth: "min(92vw, 720px)",
                borderRadius: "var(--radius)",
              }}
              onContextMenu={(e) => e.preventDefault()}
            >
              <div
                ref={videoLayerRef}
                className="absolute inset-0 bg-black"
                style={{ zIndex: 0, pointerEvents: "none" }}
              />
              <canvas
                ref={canvasRef}
                width={Math.min(projectWidth, PREVIEW_FALLBACK_MAX)}
                height={Math.min(
                  projectHeight,
                  Math.round(
                    PREVIEW_FALLBACK_MAX /
                      Math.max(projectWidth / projectHeight, 0.01),
                  ),
                )}
                className="relative block h-full w-full"
                style={{
                  zIndex: 1,
                  background: "transparent",
                  cursor:
                    boardPanMode || boardDragging
                      ? boardDragging
                        ? "grabbing"
                        : "grab"
                      : cropEditing
                        ? "crosshair"
                        : "grab",
                }}
                onMouseDown={beginVideoDrag}
                onContextMenu={(e) => e.preventDefault()}
              />
              {/* Content outside the frame stays visible but dimmed (it is not
                  exported), so its border / handles can still be grabbed. */}
              <div className="preview-outside-dim" aria-hidden />
              <VideoSelectionOverlay
                bound={selectedBound}
                visible={
                  !!selectedClipId &&
                  !cropEditing &&
                  !boardPanMode &&
                  !boardDragging
                }
              />
              {!boardPanMode && !boardDragging && (
                <CropOverlay videoBound={selectedBound} />
              )}
              {!boardPanMode && !boardDragging && !cropEditing && (
                <GradeMaskOverlay bound={gradeBound} />
              )}
              {snapGuides && (
                <div className="snap-guides" aria-hidden>
                  {snapGuides.v.map((x) => (
                    <div key={`v${x}`} className="snap-guide v" style={{ left: `${x * 100}%` }} />
                  ))}
                  {snapGuides.h.map((y) => (
                    <div key={`h${y}`} className="snap-guide h" style={{ top: `${y * 100}%` }} />
                  ))}
                </div>
              )}
              <div className="preview-text-layer">
                {activeTextClips.map((clip) => {
                  const text = clip.text || DEFAULT_TEXT();
                  const selected = clip.id === selectedClipId;
                  const locked = tracks.find(
                    (t) => t.index === clip.trackIndex,
                  )?.locked;
                  return (
                    <div
                      key={clip.id}
                      data-clip-id={clip.id}
                      className={`preview-text-item${selected ? " selected" : ""}${locked ? " locked" : ""}`}
                      style={{
                        ...textCss(
                          text,
                          frameSize.h || projectHeight,
                          projectHeight,
                        ),
                        pointerEvents:
                          boardPanMode || boardDragging ? "none" : undefined,
                      }}
                      onMouseDown={(e) => {
                        if (e.button === 2) {
                          beginBoardPan(e, true);
                          return;
                        }
                        if (boardPanMode) return;
                        beginMove(e, clip);
                      }}
                      onContextMenu={(e) => e.preventDefault()}
                      onDoubleClick={(e) => {
                        if (boardPanMode) return;
                        e.stopPropagation();
                        selectClip(clip.id);
                      }}
                      title={
                        locked
                          ? "Track locked — unlock T1 to edit"
                          : "Drag to move · use top handle to rotate"
                      }
                    >
                      {selected && !locked && !boardPanMode && !boardDragging && (
                        <div
                          className="preview-text-rotate"
                          onMouseDown={(e) => beginRotate(e, clip)}
                          title="Rotate"
                        />
                      )}
                      {text.content || "Text"}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {previewError && (
          <div className="absolute bottom-4 left-1/2 max-w-[90%] -translate-x-1/2 rounded bg-black/80 px-3 py-1 text-center text-[11px] text-[var(--danger)]">
            {previewError}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-[var(--line)] bg-[var(--bg-2)] px-3 py-2">
        <button
          type="button"
          className="transport-icon"
          title="Reset to start"
          aria-label="Reset"
          onClick={() => {
            setPlaying(false);
            setPlayhead(0);
          }}
        >
          <IconReset size={18} />
        </button>
        <button
          type="button"
          className="transport-icon transport-play"
          title={isPlaying ? "Pause" : "Play"}
          aria-label={isPlaying ? "Pause" : "Play"}
          onClick={() => {
            if (!isPlaying && playhead >= contentEnd() - 0.05) setPlayhead(0);
            setPlaying(!isPlaying);
          }}
        >
          {isPlaying ? <IconPause size={18} /> : <IconPlay size={18} />}
        </button>
        <span className="w-16 font-[var(--font-mono)] text-[11px] text-[var(--muted)]">
          {formatTime(playhead)}
        </span>
        <input
          className="slider flex-1"
          type="range"
          min={0}
          max={dur}
          step={0.01}
          value={Math.min(playhead, dur)}
          onChange={(e) => {
            setPlaying(false);
            setPlayhead(Number(e.target.value));
          }}
        />
        <span className="w-16 text-right font-[var(--font-mono)] text-[11px] text-[var(--muted)]">
          {formatTime(dur)}
        </span>
      </div>
    </section>
  );
}
