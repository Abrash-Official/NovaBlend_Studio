import { invoke } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { exists, mkdir, readDir, remove, rename, stat } from "@tauri-apps/plugin-fs";
import { exportTimeline, probeMedia } from "./api";
import { useEditorStore } from "../store/editorStore";
import { DEFAULT_EFFECTS, type MediaItem, type TimelineClip } from "../types/editor";

/**
 * "Smooth preview copy" for files the PC can't decode in real time.
 *
 * AV1 / VP9 above 1080p have no hardware decoder on many laptops (e.g. Intel
 * UHD 600-series has none for AV1): the WebView decodes them on the CPU at a
 * few fps, with stalls and broken audio. For those, a 720p H.264 copy is
 * rendered in the background (with the existing export pipeline, hardware
 * encoder) and the PREVIEW switches to it. Export always uses the original.
 */

const MAX_EDGE = 1280;
const queue: string[] = [];
let running = false;

function codecFamily(codec: string): "av1" | "vp9" | null {
  const c = codec.toLowerCase();
  if (c.includes("av1") || c.includes("av01")) return "av1";
  if (c.includes("vp9") || c.includes("vp09")) return "vp9";
  return null;
}

/** True when the WebView would have to decode this file in software. */
async function decodesInSoftware(m: MediaItem): Promise<boolean> {
  const fam = codecFamily(m.codec || "");
  if (!fam || !m.hasVideo || m.stillPath) return false;
  const w = m.codedWidth || m.width || 0;
  const h = m.codedHeight || m.height || 0;
  if (w * h <= 1920 * 1088) return false;
  try {
    const info = await navigator.mediaCapabilities.decodingInfo({
      type: "file",
      video: {
        contentType: fam === "av1" ? 'video/webm; codecs="av01.0.12M.08"' : 'video/webm; codecs="vp09.00.51.08"',
        width: w,
        height: h,
        bitrate: 20_000_000,
        framerate: Math.max(1, m.fps || 30),
      },
    });
    return !info.supported || !info.powerEfficient;
  } catch {
    return true;
  }
}

function hashPath(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function applyCopy(mediaId: string, copyPath: string) {
  const st = useEditorStore.getState();
  st.updateMedia(mediaId, {
    previewPath: copyPath,
    proxyStatus: "full",
    statusMessage: "Ready · smooth preview copy",
  });
  useEditorStore.setState((s) => ({
    clips: s.clips.map((c) => (c.mediaId === mediaId ? { ...c, previewPath: copyPath } : c)),
  }));
}

async function build(mediaId: string) {
  const m = useEditorStore.getState().media.find((x) => x.id === mediaId);
  if (!m?.path || m.previewPath !== m.path) return; // already has a lighter copy
  if (!(await decodesInSoftware(m))) return;

  const w0 = m.width || m.codedWidth || 1920;
  const h0 = m.height || m.codedHeight || 1080;
  const k = Math.min(1, MAX_EDGE / Math.max(w0, h0));
  const w = Math.max(2, Math.round((w0 * k) / 2) * 2);
  const h = Math.max(2, Math.round((h0 * k) / 2) * 2);

  const dir = await join(await invoke<string>("get_app_workdir"), "preview-copies");
  if (!(await exists(dir))) await mkdir(dir, { recursive: true });
  const fps = Math.min(60, Math.max(1, Math.round(m.fps || 30)));
  const out = await join(dir, `${hashPath(`${m.path}|${m.duration}`)}_${w}x${h}_${fps}.mp4`);

  if (!(await exists(out))) {
    const dur = Math.max(0.1, m.duration || 0);
    // Render into a private temp file and rename it only when complete: an
    // interrupted run (app closed / page reloaded) or two runs at once used
    // to leave a half-written file that was then trusted as "ready".
    const tmp = `${out.slice(0, -4)}.part-${Math.random().toString(36).slice(2, 8)}.mp4`;
    const clip: TimelineClip = {
      id: `copy_${mediaId}`,
      mediaId,
      mediaPath: m.path,
      previewPath: m.path,
      name: m.name,
      trackIndex: 0,
      trackKind: "video",
      hasAudio: !!m.hasAudio,
      start: 0,
      duration: dur,
      inPoint: 0,
      outPoint: dur,
      effects: DEFAULT_EFFECTS(),
    };
    useEditorStore.getState().updateMedia(mediaId, { statusMessage: "Making smooth preview copy…" });
    useEditorStore.getState().setStatus(`Making a smooth preview copy of “${m.name}” (4K ${codecFamily(m.codec || "")?.toUpperCase()} is too heavy to play live)…`);
    const res = await exportTimeline({
      clips: [clip],
      outputPath: tmp,
      width: w,
      height: h,
      fps,
      backgroundBlur: false,
    });
    let ok = !!res?.success && (await exists(tmp));
    if (ok) {
      try {
        const p = await probeMedia(tmp);
        ok = p.hasVideo && Math.abs((p.duration || 0) - dur) < Math.max(0.5, dur * 0.02);
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      await remove(tmp).catch(() => undefined);
      useEditorStore.getState().updateMedia(mediaId, { statusMessage: "Ready" });
      throw new Error(res?.message || "preview copy was incomplete");
    }
    if (await exists(out)) await remove(tmp).catch(() => undefined);
    else await rename(tmp, out);
  }
  // Media may have been removed meanwhile.
  if (!useEditorStore.getState().media.some((x) => x.id === mediaId)) return;
  applyCopy(mediaId, out);
  useEditorStore.getState().setStatus(`Smooth preview ready: ${m.name}`);
}

/** Temp files left by runs that never finished (app closed / page reloaded). */
let cleaned = false;
async function cleanStaleParts() {
  if (cleaned) return;
  cleaned = true;
  try {
    const dir = await join(await invoke<string>("get_app_workdir"), "preview-copies");
    if (!(await exists(dir))) return;
    for (const e of await readDir(dir)) {
      if (!e.isFile || !e.name.includes(".part-")) continue;
      const p = await join(dir, e.name);
      const st = await stat(p).catch(() => null);
      const age = st?.mtime ? Date.now() - new Date(st.mtime).getTime() : Infinity;
      if (age > 120_000) await remove(p).catch(() => undefined);
    }
  } catch {
    /* ignore */
  }
}

async function pump() {
  if (running) return;
  running = true;
  try {
    await cleanStaleParts();
    while (queue.length) {
      const id = queue.shift()!;
      try {
        await build(id);
      } catch {
        // One retry (e.g. the encoder was busy with another export).
        await new Promise((r) => setTimeout(r, 3000));
        try {
          await build(id);
        } catch (e) {
          useEditorStore.getState().setStatus(`Preview copy failed (original kept): ${e}`);
        }
      }
    }
  } finally {
    running = false;
  }
}

/**
 * The preview could not decode a smooth copy (damaged file): go back to the
 * original right away, delete the copy and make a new one.
 */
const repaired = new Set<string>();
export function reportBrokenPreviewCopy(copyPath: string) {
  if (!/[\\/]preview-copies[\\/]/.test(copyPath)) return false;
  const st = useEditorStore.getState();
  const hit = st.media.filter((m) => m.previewPath === copyPath);
  if (!hit.length) return false;
  for (const m of hit) {
    st.updateMedia(m.id, { previewPath: m.path, proxyStatus: "native", statusMessage: "Ready · repairing preview copy…" });
    useEditorStore.setState((s) => ({
      clips: s.clips.map((c) => (c.mediaId === m.id ? { ...c, previewPath: m.path } : c)),
    }));
  }
  void remove(copyPath)
    .catch(() => undefined)
    .then(() => {
      // One automatic rebuild per file per session (no endless loop).
      if (repaired.has(copyPath)) return;
      repaired.add(copyPath);
      for (const m of hit) ensurePreviewCopy(m.id);
    });
  st.setStatus("Preview copy was damaged — using the original and making a new copy…");
  return true;
}

/** Queue a smooth preview copy for one media item if it needs one. */
export function ensurePreviewCopy(mediaId: string) {
  if (!queue.includes(mediaId)) queue.push(mediaId);
  void pump();
}

/** On project open / import: check every video in the bin. */
export function ensurePreviewCopies() {
  for (const m of useEditorStore.getState().media) {
    if (m.hasVideo && !m.stillPath && m.path && m.previewPath === m.path && codecFamily(m.codec || "")) {
      ensurePreviewCopy(m.id);
    }
  }
}
