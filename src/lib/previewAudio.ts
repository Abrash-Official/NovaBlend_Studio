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
  void resolveMediaUrl(src).then((url) => {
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

  for (const clip of clips) {
    if (clip.trackKind !== "audio") continue;
    if (playhead < clip.start || playhead >= clip.start + clip.duration) continue;
    const track = tracks.find((t) => t.index === clip.trackIndex);
    if (track?.hidden) continue;
    const item = media.find((m) => m.id === clip.mediaId);
    // Media's preview copy first (e.g. MP3 made for WMA/AIFF), then the clip's.
    const src = item?.previewPath || clip.previewPath || clip.mediaPath || item?.path || "";
    if (!src) continue;
    active.add(clip.id);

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
    if (el.readyState >= 1 && !el.seeking) {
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

  // Pause clips the playhead left; drop elements of deleted clips.
  for (const [id, e] of entries) {
    if (active.has(id)) continue;
    if (!e.el.paused) e.el.pause();
    if (!clips.some((c) => c.id === id)) dispose(id);
  }
}

export function stopPreviewAudio() {
  for (const id of [...entries.keys()]) dispose(id);
}
