/**
 * Preview playback for clips on AUDIO tracks (music, voice-overs, extracted
 * audio). Video clips play their own sound in PreviewPlayer; this adds the
 * audio-track clips on top, in sync with the playhead.
 * Volume (up to +20 dB), voice effects and fades go through the Web Audio
 * engine; this module only handles source, seek and play/pause.
 */
import { MediaItem, TimelineClip, Track, voicePreviewRate } from "../types/editor";
import { releaseMediaAudio, syncMediaAudio } from "./audioEngine";
import { resolveMediaUrl } from "./mediaUrl";

type Entry = { el: HTMLAudioElement; src: string; ready: boolean };

const entries = new Map<string, Entry>();

/**
 * Audio-track files are small (extracted MP3s, music): load each one fully
 * into memory once and play it from there. Streaming them from the local
 * media server made them wait behind the video players (seconds of silence
 * when a music clip started). Bigger files still stream.
 */
const MEM_MAX_BYTES = 48 * 1024 * 1024;
const memUrl = new Map<string, string>();
const memLoading = new Map<string, Promise<string>>();
function loadIntoMemory(src: string): Promise<string> {
  const hit = memUrl.get(src);
  if (hit) return Promise.resolve(hit);
  const busy = memLoading.get(src);
  if (busy) return busy;
  const job = (async () => {
    const url = await resolveMediaUrl(src);
    try {
      const head = await fetch(url, { headers: { Range: "bytes=0-0" } });
      const total = Number(head.headers.get("Content-Range")?.split("/")[1] || 0);
      await head.arrayBuffer().catch(() => undefined);
      if (!total || total > MEM_MAX_BYTES) return url;
      const res = await fetch(url);
      if (!res.ok) return url;
      const blob = await res.blob();
      if (blob.size < total) return url;
      const type = res.headers.get("Content-Type") || blob.type || "audio/mpeg";
      const local = URL.createObjectURL(new Blob([blob], { type }));
      memUrl.set(src, local);
      return local;
    } catch {
      return url;
    } finally {
      memLoading.delete(src);
    }
  })();
  memLoading.set(src, job);
  return job;
}

function audioSrcOf(clip: TimelineClip, media: MediaItem[]) {
  const item = media.find((m) => m.id === clip.mediaId);
  return item?.previewPath || clip.previewPath || clip.mediaPath || item?.path || "";
}

/** How far ahead an audio clip gets its player ready (parked on its first sample). */
const AUDIO_PREROLL_SEC = 2.5;
const SEEK_DRIFT_PLAY = 0.25;
const SEEK_DRIFT_PAUSE = 0.05;

function graphId(clipId: string) {
  return `aclip:${clipId}`;
}

function dispose(clipId: string) {
  const e = entries.get(clipId);
  if (!e) return;
  try {
    e.el.pause();
    e.el.removeAttribute("src");
    e.el.load();
  } catch {
    /* ignore */
  }
  releaseMediaAudio(graphId(clipId));
  entries.delete(clipId);
}

function ensure(clipId: string, src: string): Entry {
  const cur = entries.get(clipId);
  if (cur && cur.src === src) return cur;
  if (cur) dispose(clipId);
  const el = new Audio();
  el.preload = "auto";
  el.crossOrigin = "anonymous"; // required for Web Audio gain on the media server URL
  const entry: Entry = { el, src, ready: false };
  entries.set(clipId, entry);
  void loadIntoMemory(src).then((url) => {
    if (entries.get(clipId) !== entry) return;
    el.src = url;
    entry.ready = true;
  });
  return entry;
}

/** Call once per preview frame. */
export function syncPreviewAudio(args: {
  clips: TimelineClip[];
  tracks: Track[];
  media: MediaItem[];
  playhead: number;
  playing: boolean;
}) {
  const { clips, tracks, media, playhead, playing } = args;
  const active = new Set<string>();
  const keep = new Set<string>();

  // Load every audio-track file of the project into memory up front (once).
  for (const clip of clips) {
    if (clip.trackKind !== "audio") continue;
    const src = audioSrcOf(clip, media);
    if (src && !memUrl.has(src) && !memLoading.has(src)) void loadIntoMemory(src);
  }

  // Pre-roll: create the player for clips starting soon and park it on its
  // first sample, so the sound starts exactly at the clip start.
  for (const clip of clips) {
    if (clip.trackKind !== "audio") continue;
    if (clip.start <= playhead || clip.start - playhead > AUDIO_PREROLL_SEC) continue;
    const track = tracks.find((t) => t.index === clip.trackIndex);
    if (track?.hidden) continue;
    const src = audioSrcOf(clip, media);
    if (!src) continue;
    keep.add(clip.id);
    const entry = ensure(clip.id, src);
    if (!entry.ready) continue;
    const el = entry.el;
    if (!el.paused) el.pause();
    if (el.readyState >= 1 && !el.seeking && Math.abs((el.currentTime || 0) - clip.inPoint) > 0.03) {
      try {
        el.currentTime = clip.inPoint;
      } catch {
        /* ignore */
      }
    }
  }

  for (const clip of clips) {
    if (clip.trackKind !== "audio") continue;
    if (playhead < clip.start || playhead >= clip.start + clip.duration) continue;
    const track = tracks.find((t) => t.index === clip.trackIndex);
    if (track?.hidden) continue;
    // Media's preview copy first (e.g. MP3 made for WMA/AIFF), then the clip's.
    const src = audioSrcOf(clip, media);
    if (!src) continue;
    active.add(clip.id);
    keep.add(clip.id);

    const entry = ensure(clip.id, src);
    if (!entry.ready) continue;
    const el = entry.el;

    const fx = clip.effects;
    const speed = Math.max(0.05, fx.speed || 1);
    const localT = playhead - clip.start;
    const mediaT = Math.min(
      clip.outPoint - 0.001,
      Math.max(clip.inPoint, clip.inPoint + Math.max(0, localT) * speed),
    );

    let gain = fx.volume ?? 1;
    const afi = fx.audioFadeIn || 0;
    const afo = fx.audioFadeOut || 0;
    if (afi > 0 && localT < afi) gain *= Math.max(0, localT / afi);
    if (afo > 0 && localT > clip.duration - afo) gain *= Math.max(0, (clip.duration - localT) / afo);
    const muted = !!track?.muted || gain < 0.001;

    void syncMediaAudio({
      id: graphId(clip.id),
      el,
      srcPath: src,
      playing,
      mediaTime: mediaT,
      volumeLinear: gain,
      voiceEffect: fx.voiceEffect || "none",
      speed,
      muted,
      controlTransport: false,
    });

    const rate = voicePreviewRate(fx.voiceEffect || "none", speed);
    if (Math.abs(el.playbackRate - rate) > 0.001) {
      try {
        el.playbackRate = rate;
      } catch {
        /* ignore */
      }
    }
    // Still loading: wait instead of seeking again (every new seek restarts
    // the load, so the sound never started).
    if (el.readyState >= 2 && !el.seeking) {
      const drift = Math.abs((el.currentTime || 0) - mediaT);
      if (drift > (playing ? SEEK_DRIFT_PLAY : SEEK_DRIFT_PAUSE)) {
        try {
          el.currentTime = mediaT;
        } catch {
          /* ignore */
        }
      }
    }
    if (playing) {
      if (el.paused) void el.play().catch(() => undefined);
    } else if (!el.paused) {
      el.pause();
    }
  }

  // Pause clips the playhead left. Players far from the playhead are closed
  // (cheap to recreate: the file is in memory), deleted clips too.
  for (const [id, e] of entries) {
    if (active.has(id)) continue;
    if (!e.el.paused) e.el.pause();
    if (keep.has(id)) continue;
    const c = clips.find((x) => x.id === id);
    if (!c || playhead < c.start - AUDIO_PREROLL_SEC - 2 || playhead > c.start + c.duration + 2) dispose(id);
  }
}

export function stopPreviewAudio() {
  for (const id of [...entries.keys()]) dispose(id);
}
