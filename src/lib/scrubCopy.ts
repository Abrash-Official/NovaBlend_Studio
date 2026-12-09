import { createScrubCopy } from "./api";
import { useEditorStore } from "../store/editorStore";
import type { MediaItem } from "../types/editor";

/**
 * "Scrub copy": a small, keyframe-dense H.264 version of a heavy video, used
 * by the preview ONLY while the playhead or a trim edge is being dragged.
 * Seeking a 2.8K HEVC original costs ~120–260 ms per jump (~6 fps scrub); the
 * scrub copy seeks in a few ms. Playback, paused frames and export keep using
 * the original. Built one at a time in the background, cached on disk.
 */

const queue: string[] = [];
let running = false;
const failed = new Set<string>();

function needsScrubCopy(m: MediaItem) {
  if (!m.hasVideo || m.stillPath || !m.path || m.scrubPath) return false;
  const w = m.width || m.codedWidth || 0;
  const h = m.height || m.codedHeight || 0;
  const heavyCodec = /hevc|h265|hvc1|av1|av01|vp9|vp09/i.test(m.codec || "");
  return Math.max(w, h) > 1280 || heavyCodec;
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const id = queue.shift()!;
      const m = useEditorStore.getState().media.find((x) => x.id === id);
      if (!m || !needsScrubCopy(m) || failed.has(m.path)) continue;
      try {
        const path = await createScrubCopy(m.path);
        // Same file may be in the bin more than once.
        for (const x of useEditorStore.getState().media) {
          if (x.path === m.path && x.scrubPath !== path) {
            useEditorStore.getState().updateMedia(x.id, { scrubPath: path });
          }
        }
      } catch {
        failed.add(m.path); // scrubbing just uses the original
      }
    }
  } finally {
    running = false;
  }
}

export function ensureScrubCopy(mediaId: string) {
  if (!queue.includes(mediaId)) queue.push(mediaId);
  void pump();
}

/** Project open / import: queue every heavy video in the bin. */
export function ensureScrubCopies() {
  for (const m of useEditorStore.getState().media) {
    if (needsScrubCopy(m)) ensureScrubCopy(m.id);
  }
}
