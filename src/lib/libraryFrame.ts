/**
 * One small frame from the user's own video, shown on the Effects / Filters /
 * Animation cards so each look can be judged before applying it.
 *
 * Kept only in memory (a ~240 px JPEG data URL) — nothing is written to disk.
 *  - random frame: one short-lived hidden <video> seeks once, draws, and is
 *    released immediately (no playback, no extra decoder left running);
 *  - current frame: copied from the preview's own <video>, which is already
 *    decoded — zero extra work.
 */
import { useEffect, useSyncExternalStore } from "react";
import { useEditorStore } from "../store/editorStore";
import { isStillClip, TimelineClip } from "../types/editor";
import { resolveMediaUrl } from "./mediaUrl";

export interface LibraryFrame {
  url: string;
  clipId: string;
  /** Frame aspect ratio (width / height). */
  aspect: number;
  /** Short description, e.g. "WICY1989.MP4 · 12:04" */
  label: string;
}

const THUMB_W = 240;

let frame: LibraryFrame | null = null;
let busy = false;
let autoTried = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function setFrame(next: LibraryFrame | null) {
  frame = next;
  emit();
}

function fmt(t: number) {
  const s = Math.max(0, Math.floor(t));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Draw any image/video source into a small JPEG data URL. */
function snapshot(src: CanvasImageSource, w: number, h: number): string | null {
  if (!w || !h) return null;
  const k = Math.min(1, THUMB_W / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext("2d");
  if (!g) return null;
  try {
    g.drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.82);
  } catch {
    return null;
  }
}

function visualClips(): TimelineClip[] {
  const { clips, tracks } = useEditorStore.getState();
  const hidden = new Set(tracks.filter((t) => t.hidden).map((t) => t.index));
  return clips.filter(
    (c) => c.trackKind === "video" && !hidden.has(c.trackIndex) && c.duration > 0,
  );
}

function sourceFor(clip: TimelineClip) {
  const media = useEditorStore.getState().media.find((m) => m.id === clip.mediaId);
  if (isStillClip(clip)) {
    return clip.stillPath || clip.previewPath || media?.previewPath || clip.mediaPath || media?.path || "";
  }
  // Same file the preview plays (always decodable here).
  return clip.previewPath || media?.previewPath || clip.mediaPath || media?.path || "";
}

/** Grab one frame from a random spot of a random clip on the timeline. */
export async function pickRandomFrame(): Promise<boolean> {
  if (busy) return false;
  const pool = visualClips();
  if (!pool.length) return false;
  busy = true;
  emit();
  try {
    // A couple of tries in case a spot is black (fades, intros).
    for (let attempt = 0; attempt < 3; attempt++) {
      const clip = pool[Math.floor(Math.random() * pool.length)];
      const path = sourceFor(clip);
      if (!path) continue;
      const url = await resolveMediaUrl(path);
      const shot = isStillClip(clip) ? await grabImage(url) : await grabVideo(url, clip);
      if (!shot) continue;
      const next = { url: shot.url, clipId: clip.id, aspect: shot.aspect, label: `${clip.name} · ${fmt(shot.t)}` };
      if (shot.dark && attempt < 2) {
        frame = frame ?? next;
        continue;
      }
      setFrame(next);
      return true;
    }
    if (frame) emit();
    return !!frame;
  } finally {
    busy = false;
    emit();
  }
}

function isDark(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = 16;
      c.height = 16;
      const g = c.getContext("2d");
      if (!g) return resolve(false);
      g.drawImage(img, 0, 0, 16, 16);
      const d = g.getImageData(0, 0, 16, 16).data;
      let sum = 0;
      for (let i = 0; i < d.length; i += 4) sum += d[i] + d[i + 1] + d[i + 2];
      resolve(sum / (d.length / 4) / 3 < 18);
    };
    img.onerror = () => resolve(false);
    img.src = url;
  });
}

type Shot = { url: string; t: number; dark: boolean; aspect: number };

function grabImage(url: string): Promise<Shot | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const shot = snapshot(img, img.naturalWidth, img.naturalHeight);
      resolve(shot ? { url: shot, t: 0, dark: false, aspect: img.naturalWidth / Math.max(1, img.naturalHeight) } : null);
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function grabVideo(
  url: string,
  clip: TimelineClip,
): Promise<Shot | null> {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.preload = "metadata";
    v.crossOrigin = "anonymous";
    let done = false;
    let target = 0;
    const finish = async (ok: boolean) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      const shot = ok ? snapshot(v, v.videoWidth, v.videoHeight) : null;
      const aspect = v.videoWidth / Math.max(1, v.videoHeight);
      // Release the decoder right away.
      try {
        v.removeAttribute("src");
        v.load();
      } catch {
        /* ignore */
      }
      if (!shot) return resolve(null);
      resolve({ url: shot, t: target, dark: await isDark(shot), aspect });
    };
    const timer = window.setTimeout(() => finish(false), 8000);
    v.onloadedmetadata = () => {
      const len = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : clip.outPoint;
      const lo = Math.max(0, Math.min(clip.inPoint, len - 0.1));
      const hi = Math.max(lo, Math.min(clip.outPoint, len) - 0.1);
      target = lo + Math.random() * (hi - lo);
      v.currentTime = target;
    };
    v.onseeked = () => {
      // Wait until the frame is actually painted into the element.
      if (typeof v.requestVideoFrameCallback === "function") {
        v.requestVideoFrameCallback(() => void finish(true));
        window.setTimeout(() => void finish(v.readyState >= 2), 600);
      } else {
        void finish(true);
      }
    };
    v.onerror = () => void finish(false);
    v.src = url;
  });
}

/** Use the frame the preview shows right now (no extra decoding). */
export function grabCurrentPreviewFrame(): boolean {
  const { clips, playhead } = useEditorStore.getState();
  const active = new Map(
    clips
      .filter(
        (c) =>
          c.trackKind === "video" &&
          playhead >= c.start - 0.001 &&
          playhead <= c.start + c.duration + 0.001,
      )
      .map((c) => [c.id, c]),
  );
  let best: { el: HTMLVideoElement; clip: TimelineClip } | null = null;
  for (const el of Array.from(document.querySelectorAll<HTMLVideoElement>("video[data-clip-id]"))) {
    const clip = active.get(el.dataset.clipId || "");
    if (!clip || el.readyState < 2 || !el.videoWidth) continue;
    // Lowest track index is drawn on top in the preview.
    if (!best || clip.trackIndex < best.clip.trackIndex) best = { el, clip };
  }
  if (!best) return false;
  const shot = snapshot(best.el, best.el.videoWidth, best.el.videoHeight);
  if (!shot) return false;
  setFrame({
    url: shot,
    aspect: best.el.videoWidth / Math.max(1, best.el.videoHeight),
    clipId: best.clip.id,
    label: `${best.clip.name} · ${fmt(playhead - best.clip.start + best.clip.inPoint)}`,
  });
  return true;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
let snap: { frame: LibraryFrame | null; busy: boolean } = { frame, busy };
function getSnap() {
  if (snap.frame !== frame || snap.busy !== busy) snap = { frame, busy };
  return snap;
}

/**
 * Current card frame. The first panel that needs one picks a random frame
 * (once); it is re-picked if its clip leaves the timeline.
 */
export function useLibraryFrame() {
  const s = useSyncExternalStore(subscribe, getSnap);
  const clipCount = useEditorStore((st) => st.clips.length);
  useEffect(() => {
    const ids = new Set(visualClips().map((c) => c.id));
    if (frame && !ids.has(frame.clipId)) {
      frame = null;
      autoTried = false;
      emit();
    }
    if (!frame && !autoTried && ids.size) {
      autoTried = true;
      void pickRandomFrame();
    }
  }, [clipCount]);
  return s;
}
