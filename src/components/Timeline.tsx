import { convertFileSrc } from "@tauri-apps/api/core";
import { detentLeft, snapToDefault } from "../lib/sliderSnap";
import { TimelineHScroll } from "./TimelineHScroll";
import { isAdjustClip } from "../lib/adjustLayers";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { createFreezeClip } from "../lib/api";
import {
  ASPECT_PRESETS,
  AspectRatioId,
  isFxClip,
  isStillClip,
  isTextClip,
  TimelineClip,
  TrackKind,
  VOICE_EFFECTS,
} from "../types/editor";
import { selectedIdsOf, useEditorStore } from "../store/editorStore";
import { animPreset, animWindows } from "../lib/clipAnimations";
import { snapClipStart, snapPlayhead } from "../lib/snap";
import {
  getLivePlayhead,
  subscribeLivePlayhead,
} from "../lib/playheadClock";
import { rulerTicks } from "../lib/timelineRuler";
import { ClipWaveform } from "./ClipWaveform";
import { ClipFilmstrip } from "./ClipFilmstrip";
import { bumpFilmGeneration, setFilmPlaybackActive } from "../lib/filmstrip";
import {
  IconAdd,
  IconBringForward,
  IconCopy,
  IconCrop,
  IconEye,
  IconEyeOff,
  IconFreeze,
  IconFullscreen,
  IconHand,
  IconKeyframe,
  IconLock,
  IconMagnet,
  IconGroup,
  IconUngroup,
  IconMute,
  IconRedo,
  IconRemoveBg,
  IconReverse,
  IconSendBackward,
  IconSplit,
  IconTrash,
  IconUndo,
  IconUnlock,
  IconVolume,
} from "./Icons";

function formatClipTc(seconds: number, fps = 30) {
  const s = Math.max(0, seconds);
  const totalFrames = Math.round(s * fps);
  const ff = totalFrames % fps;
  const totalSec = Math.floor(totalFrames / fps);
  const ss = totalSec % 60;
  const mm = Math.floor(totalSec / 60) % 60;
  const hh = Math.floor(totalSec / 3600);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  if (hh > 0) return `${pad(hh)}:${pad(mm)}:${pad(ss)}:${pad(ff)}`;
  return `${pad(mm)}:${pad(ss)}:${pad(ff)}`;
}

/** Extra space above each clip for CapCut-style name + duration meta. */
const CLIP_META_H = 16;

function clampMenuPos(x: number, y: number, w: number, h: number) {
  const pad = 10;
  return {
    x: Math.min(Math.max(pad, x), Math.max(pad, window.innerWidth - w - pad)),
    y: Math.min(Math.max(pad, y), Math.max(pad, window.innerHeight - h - pad)),
  };
}

type DragMode = "move" | "trim-in" | "trim-out";

type DragState = {
  mode: DragMode;
  id: string;
  /** Other selected / grouped clips moved along (start before the drag). */
  others?: Record<string, number>;
  originX: number;
  originStart: number;
  originIn: number;
  originOut: number;
  originDuration: number;
};

type CtxMenu = {
  x: number;
  y: number;
  clipId: string;
};

const LANE_GAP = 3;
const LANE_PAD = 5;
const TRACK_HEADER_W = 100;
/** Store default zoom (px per second); the zoom slider snaps here. */
const DEFAULT_ZOOM = 64;
/** Length of the HEVC edit "head" proxy (see start_background_proxy in Rust). */
const HEAD_PROXY_SECONDS = 60;

/** CapCut-like: text thin, video tall (film + wave), audio mid with dense wave. */
function clipHeightForKind(kind: TrackKind): number {
  switch (kind) {
    case "text":
      return 20;
    case "fx":
      return 26;
    case "audio":
      return 56;
    case "video":
    default:
      return 78;
  }
}

function collectKeyframeTimes(clip: TimelineClip): number[] {
  const fx = clip.effects;
  if (!fx) return [];
  const lists = [
    fx.scaleKeyframes,
    fx.opacityKeyframes,
    fx.posXKeyframes,
    fx.posYKeyframes,
    fx.rotationKeyframes,
  ];
  const times = new Set<number>();
  for (const list of lists) {
    for (const k of list || []) times.add(k.time);
  }
  return [...times].sort((a, b) => a - b);
}

/** Pack overlapping clips into visual lanes (overlap allowed, stacked for readability). */
function assignLanes(trackClips: TimelineClip[]): { lanes: Map<string, number>; laneCount: number } {
  const sorted = [...trackClips].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return b.duration - a.duration;
  });
  const laneEnds: number[] = [];
  const lanes = new Map<string, number>();

  for (const clip of sorted) {
    const end = clip.start + clip.duration;
    let lane = -1;
    for (let i = 0; i < laneEnds.length; i++) {
      if (laneEnds[i] <= clip.start + 0.001) {
        lane = i;
        break;
      }
    }
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(end);
    } else {
      laneEnds[lane] = end;
    }
    lanes.set(clip.id, lane);
  }

  return { lanes, laneCount: Math.max(1, laneEnds.length) };
}

function laneTint(base: string, lane: number): string {
  // Slight brightness shift per stacked lane so overlaps are easy to tell apart
  const shifts = [0, 18, -14, 28, -22];
  const shift = shifts[lane % shifts.length];
  if (!shift) return base;
  // base is a CSS var — use overlay instead via opacity in style when needed
  return base;
}

/** Playhead time that shows a clip's LAST frame (its end is exclusive). */
function trimOutFrameTime(start: number, duration: number) {
  return start + Math.max(0, duration - Math.min(1 / 30, duration * 0.5));
}

export function Timeline() {
  // useShallow: ignore playhead ticks so Timeline doesn't re-render every frame
  const {
    tracks,
    clips,
    selectedClipId,
    selectClip,
    setPlayhead,
    setPreviewTime,
    zoom,
    setZoom,
    moveClip,
    insertTrackRelative,
    pruneEmptyTracks,
    updateClip,
    timelineDuration,
    setPlaying,
    setStatus,
    splitClipAtPlayhead,
    duplicateClip,
    toggleClipReverse,
    removeClip,
    insertFreezeMediaClip,
    fps,
    bumpProcessing,
    updateTrack,
    media,
    magnetEnabled,
    setMagnetEnabled,
    pushHistory,
    undo,
    redo,
    past,
    future,
    timelineTabs,
    activeTimelineId,
    addTimeline,
    switchTimeline,
    removeSelectedClip,
    applyCropMask,
    cropEditing,
    setCropEditing,
    boardPanMode,
    setBoardPanMode,
    nudgeClipLayer,
    toggleRemoveBg,
    addQuickKeyframe,
    splitSelectedAtPlayhead,
    removeKeyframesAtTime,
    aspect,
    setAspect,
    toggleClipSelection,
    focusSelectedClip,
    groupSelectedClips,
    ungroupSelectedClips,
    setClipStarts,
  } = useEditorStore(
    useShallow((s) => ({
      tracks: s.tracks,
      clips: s.clips,
      selectedClipId: s.selectedClipId,
      selectClip: s.selectClip,
      setPlayhead: s.setPlayhead,
      setPreviewTime: s.setPreviewTime,
      zoom: s.zoom,
      setZoom: s.setZoom,
      moveClip: s.moveClip,
      insertTrackRelative: s.insertTrackRelative,
      pruneEmptyTracks: s.pruneEmptyTracks,
      updateClip: s.updateClip,
      timelineDuration: s.timelineDuration,
      setPlaying: s.setPlaying,
      setStatus: s.setStatus,
      splitClipAtPlayhead: s.splitClipAtPlayhead,
      duplicateClip: s.duplicateClip,
      toggleClipReverse: s.toggleClipReverse,
      removeClip: s.removeClip,
      insertFreezeMediaClip: s.insertFreezeMediaClip,
      fps: s.fps,
      bumpProcessing: s.bumpProcessing,
      updateTrack: s.updateTrack,
      media: s.media,
      magnetEnabled: s.magnetEnabled,
      setMagnetEnabled: s.setMagnetEnabled,
      pushHistory: s.pushHistory,
      undo: s.undo,
      redo: s.redo,
      past: s.past,
      future: s.future,
      timelineTabs: s.timelineTabs,
      activeTimelineId: s.activeTimelineId,
      addTimeline: s.addTimeline,
      switchTimeline: s.switchTimeline,
      removeSelectedClip: s.removeSelectedClip,
      applyCropMask: s.applyCropMask,
      cropEditing: s.cropEditing,
      setCropEditing: s.setCropEditing,
      boardPanMode: s.boardPanMode,
      setBoardPanMode: s.setBoardPanMode,
      nudgeClipLayer: s.nudgeClipLayer,
      toggleRemoveBg: s.toggleRemoveBg,
      addQuickKeyframe: s.addQuickKeyframe,
      splitSelectedAtPlayhead: s.splitSelectedAtPlayhead,
      removeKeyframesAtTime: s.removeKeyframesAtTime,
      aspect: s.aspect,
      setAspect: s.setAspect,
      toggleClipSelection: s.toggleClipSelection,
      focusSelectedClip: s.focusSelectedClip,
      groupSelectedClips: s.groupSelectedClips,
      ungroupSelectedClips: s.ungroupSelectedClips,
      setClipStarts: s.setClipStarts,
    })),
  );
  // Ctrl+click multi-selection, expanded to whole groups.
  const selectedIds = useEditorStore(useShallow((s) => selectedIdsOf(s)));
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectionGrouped = useMemo(
    () => clips.some((c) => c.groupId && selectedSet.has(c.id)),
    [clips, selectedSet],
  );
  /** True once the mouse moved during a clip drag (so the click after it keeps the selection). */
  const dragMovedRef = useRef(false);
  /** Mouse released before the drag listeners were attached (very fast click). */
  const earlyUpRef = useRef(false);
  const earlyUpCleanupRef = useRef<(() => void) | null>(null);

  const duration = timelineDuration();
  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRowRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const layerBoostRef = useRef<{ above?: number; below?: number }>({});
  const [drag, setDrag] = useState<DragState | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [menu, setMenu] = useState<CtxMenu | null>(null);
  const [freezing, setFreezing] = useState(false);
  const [dropTrackIndex, setDropTrackIndex] = useState<number | null>(null);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(800);
  const [zoomUi, setZoomUi] = useState(zoom);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  // Live zoom: apply the slider value once per frame while dragging (it used
  // to wait until the mouse stopped). The playhead (or the view centre when
  // the playhead is off screen) stays put on screen while zooming.
  const zoomAnchorRef = useRef<{ t: number; x: number } | null>(null);
  const zoomDragRef = useRef(false);
  /** True only while the zoom value comes from the slider itself. Without it the
   *  slider's (one frame old) copy was pushed back into the store during fast
   *  Ctrl+wheel zooming, and the two fought each other -> endless stutter. */
  const zoomFromSliderRef = useRef(false);
  useEffect(() => {
    setZoomUi(zoom);
  }, [zoom]);
  useEffect(() => {
    if (!zoomFromSliderRef.current) return;
    if (zoomUi === useEditorStore.getState().zoom) {
      zoomFromSliderRef.current = false;
      return;
    }
    const id = requestAnimationFrame(() => {
      const el = scrollRef.current;
      const z0 = Math.max(1, useEditorStore.getState().zoom);
      if (el) {
        const contentW = Math.max(1, el.clientWidth - TRACK_HEADER_W);
        const ph = getLivePlayhead();
        const phX = ph * z0 - el.scrollLeft;
        const onScreen = phX >= 0 && phX <= contentW;
        const x = onScreen ? phX : contentW / 2;
        zoomAnchorRef.current = { t: onScreen ? ph : (el.scrollLeft + x) / z0, x };
      }
      zoomFromSliderRef.current = false;
      setZoom(zoomUi);
    });
    return () => cancelAnimationFrame(id);
  }, [zoomUi, setZoom]);
  useLayoutEffect(() => {
    const a = zoomAnchorRef.current;
    const el = scrollRef.current;
    zoomAnchorRef.current = null;
    if (!a || !el) return;
    el.scrollLeft = Math.max(0, a.t * zoom - a.x);
  }, [zoom]);

  // New zoom level: filmstrip jobs queued for the old one are now stale.
  useEffect(() => {
    bumpFilmGeneration();
  }, [zoom]);

  // Playback-first: backend drops filmstrip work to 1 idle-priority FFmpeg while playing.
  const isPlaying = useEditorStore((s) => s.isPlaying);
  useEffect(() => {
    setFilmPlaybackActive(isPlaying);
  }, [isPlaying]);
  useEffect(() => () => setFilmPlaybackActive(false), []);

  const widthPx = useMemo(
    () => Math.max(800, duration * zoom),
    [duration, zoom],
  );
  // Long media makes thousands of ticks; only the ones on screen are built and
  // rendered (rebuilding all of them on every scroll / zoom step dropped the
  // timeline to ~8 fps).
  const visibleTicks = useMemo(() => {
    const margin = Math.max(400, viewportWidth);
    const z = Math.max(1, zoom);
    return rulerTicks(duration, zoom, (scrollLeft - margin) / z, (scrollLeft + viewportWidth + margin) / z);
  }, [duration, scrollLeft, viewportWidth, zoom]);
  const playheadElRef = useRef<HTMLDivElement>(null);

  // Smooth playhead via DOM only — never rewritten by React style each render
  useEffect(() => {
    const apply = (t: number) => {
      const el = playheadElRef.current;
      if (!el) return;
      el.style.transform = `translate3d(${TRACK_HEADER_W + t * zoomRef.current}px, 0, 0)`;
      // Behind the pinned track headers when scrolled past it.
      const sc = scrollRef.current;
      el.style.visibility = sc && t * zoomRef.current < sc.scrollLeft - 2 ? "hidden" : "";
    };
    apply(getLivePlayhead());
    return subscribeLivePlayhead(apply);
  }, []);
  useEffect(() => {
    const el = playheadElRef.current;
    if (!el) return;
    el.style.transform = `translate3d(${TRACK_HEADER_W + getLivePlayhead() * zoom}px, 0, 0)`;
    const sc = scrollRef.current;
    el.style.visibility = sc && getLivePlayhead() * zoom < sc.scrollLeft - 2 ? "hidden" : "";
  }, [zoom]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Only horizontal moves change the filmstrip plan. Bumping the generation on a
    // vertical-only scroll made the backend drop in-flight requests while no
    // filmstrip re-planned to re-request them (cells stuck on the blur).
    let lastLeft = el.scrollLeft;
    let raf = 0;
    // Scrollbar drags fire several scroll events per frame: re-render once per frame.
    const onScroll = () => {
      const ph = playheadElRef.current;
      if (ph) {
        ph.style.visibility =
          getLivePlayhead() * zoomRef.current < el.scrollLeft - 2 ? "hidden" : "";
      }
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const left = el.scrollLeft;
        if (left === lastLeft) return;
        lastLeft = left;
        bumpFilmGeneration();
        setScrollLeft(left);
      });
    };
    const ro = new ResizeObserver(() => setViewportWidth(el.clientWidth));
    el.addEventListener("scroll", onScroll, { passive: true });
    ro.observe(el);
    setScrollLeft(el.scrollLeft);
    setViewportWidth(el.clientWidth);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, []);

  // Mouse wheel on the timeline: Ctrl = zoom around the pointer (like the Zoom
  // slider), Shift = scroll the filmstrip left / right (like the bottom bar).
  // Plain wheel keeps scrolling the tracks up / down.
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = panelRef.current;
    if (!root) return;
    // Wheel ticks are summed and applied once per frame (a fast wheel fires
    // many events per frame; each one re-rendered the whole timeline).
    let pendingDy = 0;
    let pendingX = 0;
    let raf = 0;
    const applyZoom = () => {
      raf = 0;
      const el = scrollRef.current;
      const dy = pendingDy;
      pendingDy = 0;
      if (!el || !dy) return;
      const z0 = Math.max(1, useEditorStore.getState().zoom);
      const factor = Math.min(2, Math.max(0.5, Math.exp(-dy * 0.0015)));
      const z1 = Math.round(Math.min(160, Math.max(24, z0 * factor)) * 100) / 100;
      if (z1 === z0) return;
      // Keep the time under the pointer fixed while zooming.
      zoomAnchorRef.current = { t: (el.scrollLeft + pendingX) / z0, x: pendingX };
      zoomFromSliderRef.current = false;
      setZoom(z1);
    };
    const onWheel = (e: WheelEvent) => {
      const el = scrollRef.current;
      if (!el) return;
      if (e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
        if (!dy) return;
        const rect = el.getBoundingClientRect();
        const contentW = Math.max(1, el.clientWidth - TRACK_HEADER_W);
        pendingX = Math.max(0, Math.min(contentW, e.clientX - rect.left - TRACK_HEADER_W));
        pendingDy += dy;
        if (!raf) raf = requestAnimationFrame(applyZoom);
        return;
      }
      if (e.shiftKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const d = e.deltaMode === 1 ? raw * 33 : raw;
        el.scrollLeft = Math.max(0, el.scrollLeft + d);
      }
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      cancelAnimationFrame(raf);
      root.removeEventListener("wheel", onWheel);
    };
  }, [setZoom]);

  /** CapCut-like stack: text/FX above video, audio below. Always show V/A for layering. */
  /** Remove a clip property (fade, voice effect) from the timeline. */
  function removeClipFx(
    e: React.MouseEvent,
    clipId: string,
    patch: Partial<TimelineClip["effects"]>,
    msg: string,
    locked: boolean | undefined,
  ) {
    e.preventDefault();
    e.stopPropagation();
    if (locked) return setStatus("Track is locked");
    const st = useEditorStore.getState();
    const c = st.clips.find((x) => x.id === clipId);
    if (!c) return;
    st.pushHistory();
    st.updateClip(clipId, { effects: { ...c.effects, ...patch } });
    setStatus(msg);
  }

  /** Drag the inner edge of a fade to stretch / shrink it (like a clip trim). */
  function beginFadeDrag(
    e: React.MouseEvent,
    clipId: string,
    field: "fadeIn" | "fadeOut" | "audioFadeIn" | "audioFadeOut",
    edge: "in" | "out",
    locked: boolean | undefined,
  ) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (locked) return setStatus("Track is locked");
    const st = useEditorStore.getState();
    const c0 = st.clips.find((x) => x.id === clipId);
    if (!c0) return;
    st.pushHistory();
    const startX = e.clientX;
    const startVal = c0.effects[field] || 0;
    const maxVal = Math.max(0, c0.duration * 0.48);
    const z = Math.max(1, useEditorStore.getState().zoom);
    const onMove = (ev: MouseEvent) => {
      const dx = (ev.clientX - startX) / z;
      const v = Math.min(maxVal, Math.max(0, startVal + (edge === "in" ? dx : -dx)));
      const cur = useEditorStore.getState().clips.find((x) => x.id === clipId);
      if (!cur) return;
      useEditorStore.getState().updateClip(clipId, {
        effects: { ...cur.effects, [field]: Math.round(v * 100) / 100 },
      });
      setStatus(`${edge === "in" ? "Fade in" : "Fade out"} ${v.toFixed(2)}s`);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  /** Drag the inner edge of an In/Out animation bar to change its length. */
  function beginAnimDrag(
    e: React.MouseEvent,
    clipId: string,
    key: "animIn" | "animOut",
    locked: boolean | undefined,
  ) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    if (locked) return setStatus("Track is locked");
    const st = useEditorStore.getState();
    const c0 = st.clips.find((x) => x.id === clipId);
    const a0 = c0?.effects[key];
    if (!c0 || !a0) return;
    st.pushHistory();
    st.selectClip(clipId);
    const startX = e.clientX;
    const other = key === "animIn" ? c0.effects.animOut : c0.effects.animIn;
    const maxVal = Math.max(0.1, Math.min(5, c0.duration - (other?.id ? other.duration : 0)));
    const z = Math.max(1, st.zoom);
    const onMove = (ev: MouseEvent) => {
      const dx = (ev.clientX - startX) / z;
      const v = Math.min(maxVal, Math.max(0.1, a0.duration + (key === "animIn" ? dx : -dx)));
      const cur = useEditorStore.getState().clips.find((x) => x.id === clipId);
      if (!cur?.effects[key]) return;
      useEditorStore.getState().updateClip(clipId, {
        effects: { ...cur.effects, [key]: { ...cur.effects[key]!, duration: Math.round(v * 100) / 100 } },
      });
      setStatus(`${key === "animIn" ? "In" : "Out"} animation ${v.toFixed(2)}s`);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  const trackLayouts = useMemo(() => {
    const kindOrder = { text: 0, fx: 1, video: 2, audio: 3 } as const;
    const visible = tracks
      .filter((track) => {
        const hasClips = clips.some((c) => c.trackIndex === track.index);
        if (track.kind === "video" || track.kind === "audio") return true;
        return hasClips;
      })
      .sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.index - b.index);

    return visible.map((track) => {
      const trackClips = clips.filter((c) => c.trackIndex === track.index);
      const { lanes, laneCount } = assignLanes(trackClips);
      const lanesUsed = Math.max(1, laneCount);
      const clipH = clipHeightForKind(track.kind);
      const meta = track.kind === "text" ? 0 : CLIP_META_H;
      const laneH = clipH + meta + LANE_GAP;
      const height =
        LANE_PAD * 2 + lanesUsed * (clipH + meta) + (lanesUsed - 1) * LANE_GAP;
      return {
        track,
        trackClips,
        lanes,
        laneCount: lanesUsed,
        clipH,
        metaH: meta,
        laneH,
        height: Math.max(LANE_PAD * 2 + clipH + meta, height),
      };
    });
  }, [tracks, clips]);

  const tracksBodyHeight = useMemo(
    () => trackLayouts.reduce((sum, t) => sum + t.height, 0),
    [trackLayouts],
  );

  function trackIndexAtClientY(clientY: number): number | null {
    for (const [index, el] of trackRowRefs.current) {
      const r = el.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) return index;
    }
    return null;
  }

  function timeFromClientX(clientX: number) {
    const el = scrollRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left + el.scrollLeft - TRACK_HEADER_W;
    return Math.max(0, Math.min(duration, x / zoom));
  }

  /** Ruler click / drag: pause and put the playhead there (Space plays again). */
  const scrubRef = useRef<{ wasPlaying: boolean; startX: number; dragging: boolean } | null>(null);

  function scrubPlayheadToClientX(clientX: number, pause = true) {
    const state = useEditorStore.getState();
    let t = timeFromClientX(clientX);
    if (state.magnetEnabled) {
      const threshold = Math.max(0.05, 10 / zoom);
      t = snapPlayhead({
        time: t,
        clips: state.clips,
        duration,
        threshold,
      });
    }
    if (pause) setPlaying(false);
    setPlayhead(t);
  }

  function beginPlayheadScrub(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    setMenu(null);
    scrubRef.current = {
      wasPlaying: useEditorStore.getState().isPlaying,
      startX: e.clientX,
      dragging: false,
    };
    setScrubbing(true);
    scrubPlayheadToClientX(e.clientX, true);
  }

  useEffect(() => {
    if (!scrubbing) return;
    const onMove = (e: MouseEvent) => {
      const sc = scrubRef.current;
      if (sc && !sc.dragging) {
        if (Math.abs(e.clientX - sc.startX) < 3) return;
        sc.dragging = true;
      }
      scrubPlayheadToClientX(e.clientX);
    };
    const onUp = () => {
      const sc = scrubRef.current;
      scrubRef.current = null;
      setScrubbing(false);
      void sc; // stays paused at the new spot
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [scrubbing, zoom, duration, setPlayhead, setPlaying]);

  // Playhead or trim-edge drag → the preview switches to the light scrub
  // copies (see lib/scrubCopy) so frames follow the pointer smoothly.
  const scrubDrag = scrubbing || (!!drag && drag.mode !== "move");
  useEffect(() => {
    useEditorStore.getState().setScrubbing(scrubDrag);
  }, [scrubDrag]);
  useEffect(() => () => useEditorStore.getState().setScrubbing(false), []);

  useEffect(() => {
    if (!drag) return;
    earlyUpCleanupRef.current?.();
    earlyUpCleanupRef.current = null;
    if (earlyUpRef.current) {
      // The button went up before this effect ran: end the drag now instead of
      // leaving the clip stuck to the pointer.
      earlyUpRef.current = false;
      setDrag(null);
      setDropTrackIndex(null);
      layerBoostRef.current = {};
      pruneEmptyTracks();
      return;
    }

    const onMove = (e: MouseEvent) => {
      const dx = e.clientX - drag.originX;
      if (Math.abs(dx) > 2) dragMovedRef.current = true;
      const dTime = dx / zoom;
      const state = useEditorStore.getState();
      const clip = state.clips.find((c) => c.id === drag.id);
      if (!clip) return;
      const speed = Math.max(0.05, clip.effects.speed || 1);
      const media = state.media.find((m) => m.id === clip.mediaId);
      const mediaDur =
        isTextClip(clip) || isStillClip(clip) || isFxClip(clip)
          ? Math.max(drag.originOut + 120, 600)
          : (media?.duration ?? Math.max(drag.originOut, 0.05));
      const minLen = 0.05;

      if (drag.mode === "move") {
        const kind = clip.trackKind;
        const sameKind = state.tracks
          .filter((t) => t.kind === kind)
          .sort((a, b) => a.index - b.index);
        let dropIndex: number | undefined;

        const over = trackIndexAtClientY(e.clientY);
        if (over !== null) {
          const target = state.tracks.find((t) => t.index === over);
          if (target?.kind === kind && !target.locked) {
            dropIndex = target.index;
            // Near top/bottom edge of the row → CapCut-style new layer
            const row = trackRowRefs.current.get(over);
            if (row && sameKind.length) {
              const r = row.getBoundingClientRect();
              const edge = 14;
              if (e.clientY < r.top + edge && over === sameKind[0].index) {
                if (layerBoostRef.current.above == null) {
                  layerBoostRef.current.above = insertTrackRelative(
                    kind,
                    over,
                    "above",
                  );
                }
                dropIndex = layerBoostRef.current.above;
              } else if (
                e.clientY > r.bottom - edge &&
                over === sameKind[sameKind.length - 1].index
              ) {
                if (layerBoostRef.current.below == null) {
                  layerBoostRef.current.below = insertTrackRelative(
                    kind,
                    over,
                    "below",
                  );
                }
                dropIndex = layerBoostRef.current.below;
              }
            }
          }
        } else if (sameKind.length) {
          const firstEl = trackRowRefs.current.get(sameKind[0].index);
          const lastEl = trackRowRefs.current.get(
            sameKind[sameKind.length - 1].index,
          );
          const firstR = firstEl?.getBoundingClientRect();
          const lastR = lastEl?.getBoundingClientRect();
          if (firstR && e.clientY < firstR.top) {
            if (layerBoostRef.current.above == null) {
              layerBoostRef.current.above = insertTrackRelative(
                kind,
                sameKind[0].index,
                "above",
              );
            }
            dropIndex = layerBoostRef.current.above;
          } else if (lastR && e.clientY > lastR.bottom) {
            if (layerBoostRef.current.below == null) {
              layerBoostRef.current.below = insertTrackRelative(
                kind,
                sameKind[sameKind.length - 1].index,
                "below",
              );
            }
            dropIndex = layerBoostRef.current.below;
          }
        }

        const others = drag.others && Object.keys(drag.others).length ? drag.others : null;
        if (others) {
          // Several clips: shift them all in time together (no layer change),
          // never pushing any of them before 0.
          const minStart = Math.min(drag.originStart, ...Object.values(others));
          let delta = Math.max(-minStart, dTime);
          if (state.magnetEnabled) {
            const threshold = Math.max(0.05, 10 / zoom);
            const moving = new Set([drag.id, ...Object.keys(others)]);
            const snapped = snapClipStart({
              start: drag.originStart + delta,
              duration: clip.duration,
              clipId: clip.id,
              clips: state.clips.filter((c) => !moving.has(c.id)),
              playhead: state.playhead,
              threshold,
            });
            delta = Math.max(-minStart, snapped - drag.originStart);
          }
          const starts: Record<string, number> = { [drag.id]: drag.originStart + delta };
          for (const [id, st0] of Object.entries(others)) starts[id] = st0 + delta;
          setClipStarts(starts);
          return;
        }
        setDropTrackIndex(dropIndex ?? over);
        let nextStart = Math.max(0, drag.originStart + dTime);
        if (state.magnetEnabled) {
          const threshold = Math.max(0.05, 10 / zoom);
          nextStart = snapClipStart({
            start: nextStart,
            duration: clip.duration,
            clipId: clip.id,
            clips: state.clips,
            playhead: state.playhead,
            threshold,
          });
        }
        moveClip(drag.id, nextStart, dropIndex);
        return;
      }

      if (drag.mode === "trim-in") {
        const nextIn = Math.min(
          drag.originOut - minLen,
          Math.max(0, drag.originIn + dTime * speed),
        );
        const shifted = (nextIn - drag.originIn) / speed;
        const nextStart = Math.max(0, drag.originStart + shifted);
        updateClip(drag.id, {
          inPoint: nextIn,
          outPoint: drag.originOut,
          start: nextStart,
          duration: (drag.originOut - nextIn) / speed,
        });
        setPreviewTime(nextStart);
        return;
      }

      const nextOut = Math.min(
        mediaDur,
        Math.max(drag.originIn + minLen, drag.originOut + dTime * speed),
      );
      const nextDur = (nextOut - drag.originIn) / speed;
      updateClip(drag.id, {
        inPoint: drag.originIn,
        outPoint: nextOut,
        start: drag.originStart,
        duration: nextDur,
      });
      setPreviewTime(trimOutFrameTime(drag.originStart, nextDur));
    };

    const onUp = () => {
      setPreviewTime(null);
      setDrag(null);
      setDropTrackIndex(null);
      layerBoostRef.current = {};
      pruneEmptyTracks();
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [drag, zoom, moveClip, insertTrackRelative, pruneEmptyTracks, updateClip, setClipStarts, setPreviewTime]);

  // Clean leftover empty layers from earlier sessions
  useEffect(() => {
    pruneEmptyTracks();
  }, [pruneEmptyTracks]);

  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const next = clampMenuPos(menu.x, menu.y, rect.width, rect.height);
    if (next.x !== menu.x || next.y !== menu.y) {
      setMenu({ ...menu, x: next.x, y: next.y });
    }
  }, [menu]);

  function beginDrag(
    e: React.MouseEvent,
    clipId: string,
    mode: DragMode,
    clip: {
      start: number;
      inPoint: number;
      outPoint: number;
      duration: number;
      trackIndex: number;
    },
  ) {
    e.preventDefault();
    e.stopPropagation();
    dragMovedRef.current = false;
    // Ctrl+click: add / remove this clip from the selection (no drag).
    if (e.ctrlKey || e.metaKey) {
      setMenu(null);
      toggleClipSelection(clipId);
      return;
    }
    const locked = useEditorStore
      .getState()
      .tracks.find((t) => t.index === clip.trackIndex)?.locked;
    if (locked) {
      setStatus("Track is locked");
      selectClip(clipId);
      return;
    }
    setMenu(null);
    setPlaying(false);
    // Pressing on a clip that is already part of a multi-selection keeps the
    // selection so the whole set drags together; otherwise select just it
    // (plus its group).
    focusSelectedClip(clipId);
    const st = useEditorStore.getState();
    const group = selectedIdsOf(st).filter((id) => id !== clipId);
    let others: Record<string, number> | undefined;
    if (mode === "move" && group.length) {
      others = {};
      for (const id of group) {
        const c = st.clips.find((x) => x.id === id);
        if (c && !st.isClipLocked(id)) others[id] = c.start;
      }
    }
    pushHistory();
    layerBoostRef.current = {};
    earlyUpCleanupRef.current?.();
    earlyUpRef.current = false;
    const markEarlyUp = () => {
      earlyUpRef.current = true;
    };
    window.addEventListener("mouseup", markEarlyUp, { once: true });
    earlyUpCleanupRef.current = () => window.removeEventListener("mouseup", markEarlyUp);
    // Trim handles: show the frame at the grabbed edge in the preview (left =
    // first frame, right = last frame); the drag keeps it on the edge.
    // (the playhead itself does not move — only the preview shows the edge).
    if (mode === "trim-in") setPreviewTime(clip.start);
    else if (mode === "trim-out") setPreviewTime(trimOutFrameTime(clip.start, clip.duration));
    setDrag({
      mode,
      id: clipId,
      others,
      originX: e.clientX,
      originStart: clip.start,
      originIn: clip.inPoint,
      originOut: clip.outPoint,
      originDuration: clip.duration,
    });
  }

  function openClipMenu(e: React.MouseEvent, clipId: string) {
    e.preventDefault();
    e.stopPropagation();
    setPlaying(false);
    selectClip(clipId);
    // Rough size first; refined after mount so Delete stays on-screen
    const pos = clampMenuPos(e.clientX, e.clientY, 210, 240);
    setMenu({ x: pos.x, y: pos.y, clipId });
  }

  async function onFreeze(clipId: string) {
    const state = useEditorStore.getState();
    const clip = state.clips.find((c) => c.id === clipId);
    if (!clip || isTextClip(clip)) {
      setStatus("Freeze works on video clips");
      return;
    }
    if (
      state.playhead <= clip.start ||
      state.playhead >= clip.start + clip.duration
    ) {
      setStatus("Move playhead onto the clip to freeze");
      return;
    }
    const speed = Math.max(0.05, clip.effects.speed || 1);
    const sourceTime =
      clip.inPoint + (state.playhead - clip.start) * speed;
    const src = clip.previewPath || clip.mediaPath;
    if (!src) {
      setStatus("No media path for freeze");
      return;
    }
    setFreezing(true);
    bumpProcessing(1);
    setStatus("Creating freeze frame…");
    try {
      const freeze = await createFreezeClip({
        path: src,
        time: sourceTime,
        duration: 2,
        fps: state.fps || fps,
      });
      const mediaId = `media_${Math.random().toString(36).slice(2, 10)}`;
      insertFreezeMediaClip({
        afterClipId: clipId,
        freezeDuration: 2,
        sourceTime,
        media: {
          id: mediaId,
          name: `Freeze ${sourceTime.toFixed(2)}s`,
          path: freeze.videoPath,
          previewPath: freeze.videoPath,
          stillPath: freeze.stillPath,
          duration: 600,
          width: state.projectWidth,
          height: state.projectHeight,
          hasVideo: true,
          hasAudio: false,
          codec: "h264",
          fps: state.fps || 30,
          readyState: "ready",
          statusMessage: "Ready · still (drag to stretch)",
        },
      });
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      bumpProcessing(-1);
      setFreezing(false);
    }
  }

  const menuClip = menu
    ? clips.find((c) => c.id === menu.clipId)
    : undefined;

  return (
    <section
      ref={panelRef}
      data-ctrl-wheel=""
      className="panel mx-2 mb-1 flex h-full min-h-0 flex-col overflow-hidden"
    >
      <div className="tl-toolbar shrink-0 border-b border-[var(--line)] px-2 py-1">
        <div className="tl-tabs">
          <button
            type="button"
            className="tl-tool"
            title="New timeline in this project"
            onClick={() => addTimeline()}
          >
            <IconAdd size={14} />
          </button>
          {timelineTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`tl-tab ${tab.id === activeTimelineId ? "active" : ""}`}
              onClick={() => switchTimeline(tab.id)}
            >
              {tab.name}
            </button>
          ))}
        </div>
        <div className="tl-tools">
          <button
            type="button"
            className="tl-tool"
            title="Undo (Ctrl+Z)"
            disabled={!past.length}
            onClick={() => undo()}
          >
            <IconUndo size={14} />
          </button>
          <button
            type="button"
            className="tl-tool"
            title="Redo (Ctrl+Y)"
            disabled={!future.length}
            onClick={() => redo()}
          >
            <IconRedo size={14} />
          </button>
          <span className="tl-sep" />
          <button
            type="button"
            className="tl-tool"
            title="Split at playhead (S)"
            onClick={() => splitSelectedAtPlayhead()}
          >
            <IconSplit size={14} />
          </button>
          <button
            type="button"
            className="tl-tool danger"
            title="Delete selected (Del)"
            onClick={() => removeSelectedClip()}
          >
            <IconTrash size={14} />
          </button>
          <button
            type="button"
            className="tl-tool"
            title={`Group selected clips (Ctrl+G) — Ctrl+click clips to select several${selectedIds.length > 1 ? ` · ${selectedIds.length} selected` : ""}`}
            disabled={selectedIds.length < 2 || (selectionGrouped && clips.filter((c) => selectedSet.has(c.id)).every((c, _i, arr) => c.groupId && c.groupId === arr[0].groupId))}
            onClick={() => groupSelectedClips()}
          >
            <IconGroup size={14} />
          </button>
          <button
            type="button"
            className="tl-tool"
            title="Ungroup (Ctrl+Shift+G)"
            disabled={!selectionGrouped}
            onClick={() => ungroupSelectedClips()}
          >
            <IconUngroup size={14} />
          </button>
          <button
            type="button"
            className={`tl-tool ${cropEditing ? "on" : ""}`}
            title="Crop selected clip"
            onClick={() => {
              if (cropEditing) setCropEditing(false);
              else applyCropMask();
            }}
          >
            <IconCrop size={14} />
          </button>
          <button
            type="button"
            className="tl-tool"
            title="Bring layer forward (on top)"
            onClick={() => nudgeClipLayer("forward")}
          >
            <IconBringForward size={14} />
          </button>
          <button
            type="button"
            className="tl-tool"
            title="Send layer backward"
            onClick={() => nudgeClipLayer("backward")}
          >
            <IconSendBackward size={14} />
          </button>
          <button
            type="button"
            className="tl-tool"
            title="Remove background"
            onClick={() => toggleRemoveBg()}
          >
            <IconRemoveBg size={14} />
          </button>
          <button
            type="button"
            className="tl-tool"
            title="Keyframe at playhead"
            onClick={() => addQuickKeyframe()}
          >
            <IconKeyframe size={14} />
          </button>
          <span className="tl-sep" />
          <button
            type="button"
            className="tl-tool"
            title="Preview fullscreen"
            onClick={() => {
              const el = document.querySelector(".preview-stage");
              if (el && "requestFullscreen" in el) {
                void (el as HTMLElement).requestFullscreen().catch(() => {
                  setStatus("Fullscreen not available");
                });
              }
            }}
          >
            <IconFullscreen size={14} />
          </button>
          <button
            type="button"
            className={`tl-tool ${boardPanMode ? "on" : ""}`}
            title="Hand tool — pan the preview board"
            onClick={() => setBoardPanMode(!boardPanMode)}
          >
            <IconHand size={14} />
          </button>
          <button
            type="button"
            className={`tl-tool ${magnetEnabled ? "on" : ""}`}
            title={`Magnet ${magnetEnabled ? "ON" : "OFF"} (P) — snapping on the timeline, the preview and all sliders`}
            onClick={() => setMagnetEnabled(!magnetEnabled)}
          >
            <IconMagnet size={14} />
          </button>
          <label className="ml-2 flex items-center gap-1 text-[11px] text-[var(--muted)]">
            Ratio
            <select
              className="toolbar-select"
              value={aspect}
              onChange={(e) => setAspect(e.target.value as AspectRatioId)}
              title="Project aspect ratio"
            >
              {(Object.keys(ASPECT_PRESETS) as AspectRatioId[]).map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label className="ml-2 flex items-center gap-2 text-xs text-[var(--muted)]">
            Zoom
            <span
              className={`relative inline-flex items-center${zoomUi === DEFAULT_ZOOM ? " slider-snapped" : ""}`}
            >
              <span
                className={`slider-detent${zoomUi === DEFAULT_ZOOM ? " on" : ""}`}
                style={{ left: detentLeft(DEFAULT_ZOOM, 24, 160, 14) }}
                aria-hidden
              />
              <input
                className="slider w-28"
                type="range"
                min={24}
                max={160}
                value={zoomUi}
                title="Zoom (double-click to reset)"
                onPointerDown={() => (zoomDragRef.current = true)}
                onPointerUp={() => (zoomDragRef.current = false)}
                onPointerCancel={() => (zoomDragRef.current = false)}
                onDoubleClick={() => {
                  zoomFromSliderRef.current = true;
                  setZoomUi(DEFAULT_ZOOM);
                }}
                onChange={(e) => {
                  zoomFromSliderRef.current = true;
                  const v = Number(e.target.value);
                  setZoomUi(zoomDragRef.current ? snapToDefault(v, DEFAULT_ZOOM, 24, 160) : v);
                }}
              />
            </span>
          </label>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="tl-scroll relative min-h-0 flex-1 overflow-auto"
      >
        <div style={{ width: widthPx + TRACK_HEADER_W, minHeight: 24 + tracksBodyHeight }}>
          <div className="sticky top-0 z-[50] flex h-6 border-b border-[var(--line)] bg-[var(--bg-2)]">
            <div className="tl-corner sticky left-0 shrink-0 border-r border-[var(--line)] bg-[var(--bg-2)]" style={{ width: TRACK_HEADER_W }} />
            <div
              className="relative flex-1 cursor-ew-resize"
              data-ruler="1"
              style={{ width: widthPx }}
              onMouseDown={beginPlayheadScrub}
            >
              {visibleTicks.map(({ t, major, label }) => (
                <div
                  key={t}
                  className={`pointer-events-none absolute top-0 h-full border-l text-[10px] ${
                    major
                      ? "border-[var(--line)] text-[var(--muted)]"
                      : "border-[var(--line)]/40 text-transparent"
                  }`}
                  style={{ left: t * zoom }}
                >
                  {major && <span className="ml-1 whitespace-nowrap">{label}</span>}
                </div>
              ))}
            </div>
          </div>

          {trackLayouts.map(({ track, trackClips, lanes, laneCount, height, clipH, metaH, laneH }) => (
            <div
              key={track.id}
              ref={(el) => {
                if (el) trackRowRefs.current.set(track.index, el);
                else trackRowRefs.current.delete(track.index);
              }}
              className="flex shrink-0 overflow-clip border-b border-[var(--line)]"
              style={{
                height,
                minHeight: height,
                maxHeight: height,
                background:
                  dropTrackIndex === track.index && drag?.mode === "move"
                    ? "rgba(0, 196, 204, 0.08)"
                    : undefined,
              }}
            >
              <div className="track-header sticky left-0 z-[45] flex w-[100px] shrink-0 flex-col justify-center gap-1 overflow-hidden border-r border-[var(--line)] bg-[var(--bg-2)] px-1.5 text-xs text-[var(--muted)]">
                <div className="flex items-center gap-1">
                  <div className="min-w-0 flex-1 truncate font-medium text-[var(--text)]">
                    {track.name}
                  </div>
                  {laneCount > 1 && (
                    <span className="shrink-0 text-[9px] text-[var(--warn)]">{laneCount}</span>
                  )}
                </div>
                <div className="track-controls">
                  <button
                    type="button"
                    className={`track-ctrl ${track.locked ? "on" : ""}`}
                    title={track.locked ? "Unlock track" : "Lock track"}
                    onClick={(e) => {
                      e.stopPropagation();
                      updateTrack(track.index, { locked: !track.locked });
                    }}
                  >
                    {track.locked ? <IconLock size={12} /> : <IconUnlock size={12} />}
                  </button>
                  <button
                    type="button"
                    className={`track-ctrl ${track.hidden ? "on danger" : ""}`}
                    title={track.hidden ? "Show track" : "Hide track"}
                    onClick={(e) => {
                      e.stopPropagation();
                      updateTrack(track.index, { hidden: !track.hidden });
                    }}
                  >
                    {track.hidden ? <IconEyeOff size={12} /> : <IconEye size={12} />}
                  </button>
                  {(track.kind === "video" || track.kind === "audio") && (
                    <button
                      type="button"
                      className={`track-ctrl ${track.muted ? "on danger" : ""}`}
                      title={track.muted ? "Unmute track" : "Mute track"}
                      onClick={(e) => {
                        e.stopPropagation();
                        updateTrack(track.index, { muted: !track.muted });
                      }}
                    >
                      {track.muted ? <IconMute size={12} /> : <IconVolume size={12} />}
                    </button>
                  )}
                </div>
              </div>
              <div
                className="relative overflow-hidden"
                style={{ width: widthPx, height, minHeight: height }}
              >
                {laneCount > 1 &&
                  Array.from({ length: laneCount - 1 }).map((_, i) => (
                    <div
                      key={`guide-${i}`}
                      className="pointer-events-none absolute left-0 right-0 border-t border-dashed border-[var(--line)]/70"
                      style={{ top: LANE_PAD + (i + 1) * laneH - LANE_GAP / 2 }}
                    />
                  ))}

                {trackClips.map((clip) => {
                  const lane = lanes.get(clip.id) ?? 0;
                  const left = clip.start * zoom;
                  const width = Math.max(16, clip.duration * zoom);
                  const top = LANE_PAD + lane * laneH;
                  const selected = selectedSet.has(clip.id);
                  const primarySel = clip.id === selectedClipId;
                  const color =
                    clip.trackKind === "audio"
                      ? "var(--clip-a)"
                      : isAdjustClip(clip)
                        ? "var(--clip-adj)"
                      : isFxClip(clip)
                        ? "var(--clip-fx)"
                        : isTextClip(clip)
                          ? "var(--clip-t)"
                          : "var(--clip-v)";
                  const handleW = 7;
                  const brightness = 1 + (lane % 3) * 0.08;
                  const mediaItem = media.find((m) => m.id === clip.mediaId);
                  const wavePath =
                    clip.mediaPath ||
                    mediaItem?.path ||
                    clip.previewPath ||
                    mediaItem?.previewPath ||
                    "";
                  const filmPath =
                    clip.trackKind === "video" && !isStillClip(clip)
                      ? clip.previewPath ||
                        clip.mediaPath ||
                        mediaItem?.previewPath ||
                        mediaItem?.path ||
                        ""
                      : "";
                  // Original file: fallback for frames the preview file lacks.
                  const filmOriginal = clip.mediaPath || mediaItem?.path || "";
                  // HEVC "head" proxy only covers source 0-60s until the full
                  // proxy is ready; read later frames from the original.
                  const filmPrimaryMax =
                    mediaItem?.proxyStatus === "head" &&
                    filmOriginal &&
                    filmPath !== filmOriginal
                      ? HEAD_PROXY_SECONDS - 1
                      : undefined;
                  const mediaDur = Math.max(
                    0.05,
                    mediaItem?.duration || clip.outPoint || clip.duration,
                  );
                  const showWave =
                    !!wavePath &&
                    !!clip.hasAudio &&
                    (clip.trackKind === "audio" ||
                      (clip.trackKind === "video" && !isStillClip(clip)));
                  // Freeze frames / images have no thumbnail file, only the
                  // still itself: show that (the clip was an empty box).
                  const thumbFile =
                    mediaItem?.thumbPath ||
                    (isStillClip(clip)
                      ? clip.stillPath || mediaItem?.stillPath
                      : undefined);
                  const thumb = thumbFile ? convertFileSrc(thumbFile) : undefined;
                  const kfTimes = collectKeyframeTimes(clip);
                  const innerW = Math.max(0, width - handleW * 2);
                  const filmH = showWave
                    ? Math.max(22, Math.floor(clipH * 0.56))
                    : clipH;
                  // Video: picture fade (transitions) when set, else audio fade.
                  const fadeInField: "fadeIn" | "audioFadeIn" =
                    clip.trackKind === "audio" ||
                    (clip.hasAudio && !(clip.effects.fadeIn > 0))
                      ? "audioFadeIn"
                      : "fadeIn";
                  const fadeOutField: "fadeOut" | "audioFadeOut" =
                    clip.trackKind === "audio" ||
                    (clip.hasAudio && !(clip.effects.fadeOut > 0))
                      ? "audioFadeOut"
                      : "fadeOut";
                  const fadeInSec = clip.effects[fadeInField] || 0;
                  const fadeOutSec = clip.effects[fadeOutField] || 0;
                  const voice = clip.effects.voiceEffect;
                  const voiceLabel =
                    voice && voice !== "none"
                      ? VOICE_EFFECTS.find((v) => v.id === voice)?.label || voice
                      : "";
                  const fadeInPx = Math.min(
                    innerW * 0.48,
                    Math.max(0, fadeInSec) * zoom,
                  );
                  const fadeOutPx = Math.min(
                    innerW * 0.48,
                    Math.max(0, fadeOutSec) * zoom,
                  );

                  return (
                    <div
                      key={clip.id}
                      data-clip-id={clip.id}
                      className="absolute select-none"
                      style={{
                        left,
                        width,
                        top,
                        height: clipH + metaH,
                        zIndex: selected || drag?.id === clip.id ? 8 : 1 + lane,
                        opacity: track.hidden ? 0.35 : track.muted ? 0.7 : 1,
                      }}
                    >
                      {metaH > 0 && (
                        <div className="tl-clip-meta" title={clip.name}>
                          <span className="tl-clip-meta-name">
                            {clip.groupId && (
                              <span className="tl-clip-group" title="Grouped — selects and moves with its group">
                                <IconGroup size={10} />
                              </span>
                            )}
                            {clip.name}
                          </span>
                          <span className="tl-clip-meta-dur">
                            {formatClipTc(clip.duration, fps)}
                          </span>
                        </div>
                      )}
                      <div
                        className={`absolute overflow-hidden text-white tl-clip tl-clip-${clip.trackKind}`}
                        style={{
                          left: 0,
                          right: 0,
                          top: metaH,
                          height: clipH,
                          borderRadius: clip.trackKind === "text" ? 3 : 5,
                          background: laneTint(color, lane),
                          filter: `brightness(${brightness})`,
                          boxShadow: selected
                            ? primarySel || selectedIds.length < 2
                              ? "inset 0 0 0 1.5px rgba(255,255,255,0.85)"
                              : "inset 0 0 0 1.5px rgba(0,196,204,0.9)"
                            : "inset 0 0 0 1px rgba(255,255,255,0.12)",
                          cursor: track.locked ? "not-allowed" : undefined,
                        }}
                        title={`${clip.name} · ${formatClipTc(clip.duration, fps)}${track.locked ? " · locked" : " · drag up/down to change layer"}`}
                        onClick={(e) => {
                          // Ctrl+click is handled on mouse down; a click after
                          // dragging a multi-selection must keep it.
                          if (e.ctrlKey || e.metaKey || dragMovedRef.current) {
                            dragMovedRef.current = false;
                            return;
                          }
                          selectClip(clip.id);
                          // A plain click on a video / image / audio / text clip
                          // shows its first frame (not filters / adjust layers,
                          // and not the trim edges).
                          // The playhead stays where it is (preview only).
                          if (
                            clip.trackKind !== "fx" &&
                            !(e.target as HTMLElement).closest(".clip-trim")
                          ) {
                            const wasPlaying = useEditorStore.getState().isPlaying;
                            setPlaying(false);
                            const show = () => setPreviewTime(clip.start);
                            // Pausing writes the live playhead back (which
                            // clears the preview time) — set it after that.
                            if (wasPlaying) requestAnimationFrame(() => requestAnimationFrame(show));
                            else show();
                          }
                        }}
                        onContextMenu={(e) => {
                          if (track.locked) {
                            e.preventDefault();
                            setStatus("Track is locked");
                            selectClip(clip.id);
                            return;
                          }
                          openClipMenu(e, clip.id);
                        }}
                      >
                        <div
                          className="clip-trim clip-trim-left"
                          onMouseDown={(e) =>
                            beginDrag(e, clip.id, "trim-in", clip)
                          }
                          onContextMenu={(e) => openClipMenu(e, clip.id)}
                          title="Trim start"
                        />

                        <div
                          className="absolute bottom-0 top-0 cursor-grab overflow-hidden active:cursor-grabbing"
                          style={{ left: handleW, right: handleW }}
                          onMouseDown={(e) =>
                            beginDrag(e, clip.id, "move", clip)
                          }
                          onContextMenu={(e) => openClipMenu(e, clip.id)}
                        >
                          {clip.trackKind === "video" && filmPath && (
                            <ClipFilmstrip
                              path={filmPath}
                              width={innerW}
                              height={filmH}
                              inPoint={clip.inPoint}
                              outPoint={clip.outPoint}
                              zoom={zoom}
                              clipLeftPx={left + handleW}
                              scrollLeft={scrollLeft}
                              viewportWidth={viewportWidth}
                              fallbackThumb={thumb}
                              fallbackPath={filmOriginal || undefined}
                              primaryMaxTime={filmPrimaryMax}
                            />
                          )}

                          {clip.trackKind === "video" &&
                            !filmPath &&
                            thumb && (
                              <div
                                className="tl-filmstrip-fallback"
                                style={{ backgroundImage: `url(${thumb})` }}
                              />
                            )}

                          {showWave && clip.trackKind === "video" && (
                            <div
                              className="tl-wave-overlay"
                              style={{ height: Math.max(14, clipH - filmH) }}
                            >
                              <ClipWaveform
                                path={wavePath}
                                width={innerW}
                                height={Math.max(14, clipH - filmH)}
                                mode="overlay"
                                color="rgba(110, 182, 255, 0.95)"
                                peakColor="rgba(255, 138, 64, 0.95)"
                                inPoint={clip.inPoint}
                                outPoint={clip.outPoint}
                                mediaDuration={mediaDur}
                                amplitude={clip.effects.volume ?? 1}
                                clipLeftPx={left + handleW}
                                scrollLeft={scrollLeft}
                                viewportWidth={viewportWidth}
                                zoom={zoom}
                              />
                            </div>
                          )}

                          {showWave && clip.trackKind === "audio" && (
                            <div className="tl-wave-fill">
                              <ClipWaveform
                                path={wavePath}
                                width={innerW}
                                height={clipH}
                                mode="fill"
                                color="rgba(90, 168, 255, 0.95)"
                                peakColor="rgba(255, 138, 64, 0.95)"
                                inPoint={clip.inPoint}
                                outPoint={clip.outPoint}
                                mediaDuration={mediaDur}
                                amplitude={clip.effects.volume ?? 1}
                                clipLeftPx={left + handleW}
                                scrollLeft={scrollLeft}
                                viewportWidth={viewportWidth}
                                zoom={zoom}
                              />
                            </div>
                          )}

                          {fadeInPx > 2 && (
                            <div
                              className="tl-fade"
                              style={{ width: fadeInPx }}
                              title={`Fade in ${fadeInSec.toFixed(2)}s · drag edge to stretch · right-click to remove`}
                            >
                              <div
                                className="tl-fade-grip"
                                onMouseDown={(e) =>
                                  beginFadeDrag(e, clip.id, fadeInField, "in", track.locked)
                                }
                                onContextMenu={(e) =>
                                  removeClipFx(e, clip.id, { [fadeInField]: 0 }, "Fade in removed", track.locked)
                                }
                              />
                              <svg
                                className="tl-fade-svg"
                                viewBox="0 0 100 100"
                                preserveAspectRatio="none"
                                aria-hidden
                              >
                                <path
                                  d="M0 100 C 25 100, 55 55, 100 0 L 0 0 Z"
                                  fill="rgba(0,0,0,0.58)"
                                />
                                <path
                                  d="M0 100 C 25 100, 55 55, 100 0"
                                  fill="none"
                                  stroke="rgba(255,255,255,0.45)"
                                  strokeWidth="1.5"
                                  vectorEffect="non-scaling-stroke"
                                />
                              </svg>
                            </div>
                          )}
                          {fadeOutPx > 2 && (
                            <div
                              className="tl-fade tl-fade-end"
                              style={{ width: fadeOutPx }}
                              title={`Fade out ${fadeOutSec.toFixed(2)}s · drag edge to stretch · right-click to remove`}
                            >
                              <div
                                className="tl-fade-grip"
                                onMouseDown={(e) =>
                                  beginFadeDrag(e, clip.id, fadeOutField, "out", track.locked)
                                }
                                onContextMenu={(e) =>
                                  removeClipFx(e, clip.id, { [fadeOutField]: 0 }, "Fade out removed", track.locked)
                                }
                              />
                              <svg
                                className="tl-fade-svg"
                                viewBox="0 0 100 100"
                                preserveAspectRatio="none"
                                aria-hidden
                              >
                                <path
                                  d="M100 100 C 75 100, 45 55, 0 0 L 100 0 Z"
                                  fill="rgba(0,0,0,0.58)"
                                />
                                <path
                                  d="M100 100 C 75 100, 45 55, 0 0"
                                  fill="none"
                                  stroke="rgba(255,255,255,0.45)"
                                  strokeWidth="1.5"
                                  vectorEffect="non-scaling-stroke"
                                />
                              </svg>
                            </div>
                          )}

                          {clip.trackKind === "video" &&
                            (() => {
                              const { dIn, dOut, combo } = animWindows(clip.effects, clip.duration);
                              const inP = animPreset(clip.effects.animIn?.id);
                              const outP = animPreset(clip.effects.animOut?.id);
                              const comboP = combo ? animPreset(combo.id) : undefined;
                              const remove = (ev: React.MouseEvent, k: "animIn" | "animOut" | "animCombo", label: string) =>
                                removeClipFx(ev, clip.id, { [k]: null }, `${label} animation removed`, track.locked);
                              return (
                                <>
                                  {inP && dIn > 0 && (
                                    <div
                                      className="tl-anim tl-anim-in"
                                      style={{ width: Math.max(10, Math.min(innerW, dIn * zoom)) }}
                                      title={`In: ${inP.label} · ${dIn.toFixed(2)}s — drag the edge to change length · right-click to remove`}
                                      onContextMenu={(ev) => remove(ev, "animIn", "In")}
                                    >
                                      <span className="tl-anim-label">↗ {inP.label}</span>
                                      <div
                                        className="tl-anim-grip"
                                        onMouseDown={(ev) => beginAnimDrag(ev, clip.id, "animIn", track.locked)}
                                      />
                                    </div>
                                  )}
                                  {outP && dOut > 0 && (
                                    <div
                                      className="tl-anim tl-anim-out"
                                      style={{ width: Math.max(10, Math.min(innerW, dOut * zoom)) }}
                                      title={`Out: ${outP.label} · ${dOut.toFixed(2)}s — drag the edge to change length · right-click to remove`}
                                      onContextMenu={(ev) => remove(ev, "animOut", "Out")}
                                    >
                                      <div
                                        className="tl-anim-grip"
                                        onMouseDown={(ev) => beginAnimDrag(ev, clip.id, "animOut", track.locked)}
                                      />
                                      <span className="tl-anim-label">{outP.label} ↘</span>
                                    </div>
                                  )}
                                  {comboP && (
                                    <div
                                      className="tl-anim tl-anim-combo"
                                      title={`Combo: ${comboP.label} · loop ${combo!.duration.toFixed(1)}s · right-click to remove`}
                                      onContextMenu={(ev) => remove(ev, "animCombo", "Combo")}
                                    >
                                      <span className="tl-anim-label">⟲ {comboP.label}</span>
                                    </div>
                                  )}
                                </>
                              );
                            })()}

                          {voiceLabel && innerW > 46 && (
                            <span
                              className="tl-fx-badge"
                              title={`Voice effect: ${voiceLabel}`}
                            >
                              <span className="truncate">♪ {voiceLabel}</span>
                              <button
                                type="button"
                                className="tl-fx-badge-x"
                                title="Remove voice effect"
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) =>
                                  removeClipFx(e, clip.id, { voiceEffect: "none" }, "Voice effect removed", track.locked)
                                }
                              >
                                ×
                              </button>
                            </span>
                          )}

                          {clip.trackKind === "text" && (
                            <div className="tl-clip-label thin">
                              <div className="truncate font-medium leading-none">
                                {clip.name}
                              </div>
                            </div>
                          )}

                          {kfTimes.map((t) => {
                            const x =
                              (t / Math.max(0.05, clip.duration)) * innerW;
                            if (x < 2 || x > innerW - 2) return null;
                            const absT = clip.start + t;
                            return (
                              <button
                                key={`kf-${t}`}
                                type="button"
                                className="tl-kf-mark"
                                style={{ left: x }}
                                title="Click to jump · Right-click to delete"
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  setPlaying(false);
                                  selectClip(clip.id);
                                  setPlayhead(absT);
                                }}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                }}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  if (track.locked) {
                                    setStatus("Track is locked");
                                    return;
                                  }
                                  pushHistory();
                                  removeKeyframesAtTime(clip.id, t);
                                  selectClip(clip.id);
                                  setPlayhead(absT);
                                }}
                              />
                            );
                          })}
                        </div>

                        <div
                          className="clip-trim clip-trim-right"
                          onMouseDown={(e) =>
                            beginDrag(e, clip.id, "trim-out", clip)
                          }
                          title="Trim end"
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* CapCut-style playhead — transform set only via playheadClock (smooth at any zoom) */}
          <div
            ref={playheadElRef}
            className="tl-playhead"
            style={{
              left: 0,
              height: 24 + tracksBodyHeight,
              willChange: "transform",
            }}
            onMouseDown={beginPlayheadScrub}
          >
            <div className="tl-playhead-handle" title="Drag playhead" />
            <div className="tl-playhead-line" />
          </div>
        </div>
      </div>
      <TimelineHScroll scrollRef={scrollRef} leftInset={TRACK_HEADER_W} />

      {menu &&
        menuClip &&
        createPortal(
          <div
            ref={menuRef}
            className="ctx-menu"
            style={{ left: menu.x, top: menu.y }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                splitClipAtPlayhead(menu.clipId);
                setMenu(null);
              }}
            >
              <IconSplit size={14} />
              Split at playhead
              <span className="ctx-kbd">S</span>
            </button>
            {!isTextClip(menuClip) && (
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  toggleClipReverse(menu.clipId);
                  setMenu(null);
                }}
              >
                <IconReverse size={14} />
                {menuClip.effects.reverse ? "Undo reverse" : "Reverse"}
              </button>
            )}
            {menuClip.trackKind === "video" && !isTextClip(menuClip) && (
              <button
                type="button"
                className="ctx-item"
                disabled={freezing}
                onClick={() => {
                  const id = menu.clipId;
                  setMenu(null);
                  void onFreeze(id);
                }}
              >
                <IconFreeze size={14} />
                {freezing ? "Freezing…" : "Freeze frame (2s)"}
              </button>
            )}
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                duplicateClip(menu.clipId);
                setMenu(null);
              }}
            >
              <IconCopy size={14} />
              Duplicate
              <span className="ctx-kbd">Ctrl+D</span>
            </button>
            <div className="ctx-sep" />
            <button
              type="button"
              className="ctx-item danger"
              onClick={() => {
                removeClip(menu.clipId);
                setMenu(null);
              }}
            >
              <IconTrash size={14} />
              Delete
              <span className="ctx-kbd">Del</span>
            </button>
          </div>,
          document.body,
        )}
    </section>
  );
}
