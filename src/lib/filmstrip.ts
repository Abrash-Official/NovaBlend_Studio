import { convertFileSrc, invoke } from "@tauri-apps/api/core";

/* ------------------------------------------------------------------ */
/* Frame cache (bounded LRU)                                           */
/* ------------------------------------------------------------------ */

/**
 * Max frames kept across all clips. Oldest (least recently used) are evicted.
 * Sized for several visible clips × (viewport + 2 × FILM_OVERSCAN_CELLS) cells.
 */
const FRAME_CACHE_MAX = 600;

/** LRU order: `${path}::${bucket}` → { path, bucket }. Map keeps insertion order. */
const lru = new Map<string, { path: string; bucket: number }>();
/** Per-path index for fast exact and nearest lookups: path → bucket → asset URL. */
const byPath = new Map<string, Map<number, string>>();

function bucketOf(time: number) {
  return Math.round(time * 2) / 2;
}

function cacheKey(path: string, bucket: number) {
  return `${path}::${bucket.toFixed(1)}`;
}

function touch(path: string, bucket: number) {
  const key = cacheKey(path, bucket);
  lru.delete(key);
  lru.set(key, { path, bucket });
}

/** path → listeners re-rendering filmstrips that show this source. */
const listeners = new Map<string, Set<() => void>>();

/**
 * Re-render whenever a frame for any of `paths` lands in the cache, no matter
 * which filmstrip requested it (two clips of the same file share frames).
 */
export function subscribeFrames(paths: string[], cb: () => void): () => void {
  const unique = [...new Set(paths.filter(Boolean))];
  for (const p of unique) {
    let set = listeners.get(p);
    if (!set) {
      set = new Set();
      listeners.set(p, set);
    }
    set.add(cb);
  }
  return () => {
    for (const p of unique) {
      const set = listeners.get(p);
      set?.delete(cb);
      if (set && set.size === 0) listeners.delete(p);
    }
  };
}

function cachePut(path: string, bucket: number, url: string) {
  let m = byPath.get(path);
  if (!m) {
    m = new Map();
    byPath.set(path, m);
  }
  m.set(bucket, url);
  touch(path, bucket);
  while (lru.size > FRAME_CACHE_MAX) {
    const oldest = lru.keys().next().value as string;
    const entry = lru.get(oldest)!;
    lru.delete(oldest);
    const pm = byPath.get(entry.path);
    pm?.delete(entry.bucket);
    if (pm && pm.size === 0) byPath.delete(entry.path);
  }
  listeners.get(path)?.forEach((cb) => cb());
}

/** Synchronous cache read (marks the entry as recently used). */
export function getCachedFrame(path: string, time: number): string | undefined {
  const bucket = bucketOf(time);
  const url = byPath.get(path)?.get(bucket);
  if (url) touch(path, bucket);
  return url;
}

/** Any loaded frame for this source (used for the strip backdrop). */
export function anyCachedFrame(path: string): string | undefined {
  const m = byPath.get(path);
  if (!m) return undefined;
  for (const url of m.values()) return url;
  return undefined;
}

/** Closest already-loaded frame for this clip source (no distance limit). */
export function nearestCachedFrame(path: string, time: number): string | undefined {
  const m = byPath.get(path);
  if (!m || m.size === 0) return undefined;
  let best: string | undefined;
  let bestD = Infinity;
  for (const [b, url] of m) {
    const d = Math.abs(b - time);
    if (d < bestD) {
      bestD = d;
      best = url;
    }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Scroll / zoom generation                                            */
/* ------------------------------------------------------------------ */

/**
 * Rust's FILM_GENERATION is the authority. This module can be re-created (Vite
 * HMR, page reload) while the Rust process keeps its counter, so:
 *  - seed from the clock, so a fresh module never starts below Rust's value;
 *  - adopt Rust's value from every bump / frame response (syncFilmGeneration).
 * Without this, a reload reset the JS counter to 0 and Rust dropped every
 * non-cached request as stale.
 */
let generation = Date.now();
let notifyTimer: ReturnType<typeof setTimeout> | undefined;

export function currentFilmGeneration() {
  return generation;
}

/** Adopt a newer generation reported by Rust. Returns true if ours was behind. */
function syncFilmGeneration(remote: number | undefined | null) {
  if (typeof remote === "number" && remote > generation) {
    generation = remote;
    return true;
  }
  return false;
}

function sendGeneration() {
  void invoke<number>("bump_film_generation", { generation })
    .then(syncFilmGeneration)
    .catch(() => {
      /* backend not ready */
    });
}

// Handshake on module load (startup and every HMR re-evaluation).
sendGeneration();

/**
 * Call on every horizontal timeline scroll / zoom. Bumps the generation right
 * away and tells the backend shortly after (debounced), so queued jobs for the
 * old viewport are dropped even if the new viewport is fully cached.
 */
export function bumpFilmGeneration() {
  generation += 1;
  if (notifyTimer) clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => {
    notifyTimer = undefined;
    sendGeneration();
  }, FILM_REQUEST_DEBOUNCE_MS);
}

/** Temporary diagnostics for skipped / dropped filmstrip cells (dev only). */
export function filmDebug(...args: unknown[]) {
  if (import.meta.env.DEV) console.warn("[filmstrip]", ...args);
}

/** Delay before new backend requests while scrolling / zooming (paused). */
export const FILM_REQUEST_DEBOUNCE_MS = 35;
/** Max concurrent frame requests per filmstrip while paused (backend caps at 4-6). */
export const FILM_FETCH_CONCURRENCY = 4;

/** No new thumbnail requests for this long after Play (Rust enforces it too). */
export const FILM_PLAY_GRACE_MS = 500;

/**
 * Playback-first scheduling: while the preview plays, new thumbnail work is
 * limited to 1 request with a longer debounce (backend: 1 idle-priority process)
 * and no prefetch. Cached frames still render immediately either way.
 */
export function filmFetchSettings(playing: boolean) {
  return playing
    ? {
        concurrency: 1,
        debounceMs: 250,
        prefetch: false,
        prefetchConcurrency: 0,
        prefetchDelayMs: 0,
      }
    : {
        concurrency: FILM_FETCH_CONCURRENCY,
        debounceMs: FILM_REQUEST_DEBOUNCE_MS,
        // Off-screen buffer: paused only, 350ms after every visible cell is
        // done, 1 at a time, so it never holds slots a small scroll needs.
        prefetch: true,
        prefetchConcurrency: 1,
        prefetchDelayMs: 350,
      };
}

/**
 * Unknown until the first call, so the first value is always sent. A module
 * reload must not assume Rust's flag is false (it could be stuck at "playing",
 * i.e. 1 idle-priority process).
 */
let playbackActive: boolean | undefined;
/** performance.now() when playback last started. */
let playbackStartedAt = 0;

/**
 * Tell the backend whether the preview is playing (only sends on change).
 * Play start bumps the generation right away (not debounced), so every queued
 * paused-mode thumbnail job is dropped before it spawns FFmpeg.
 */
export function setFilmPlaybackActive(playing: boolean) {
  if (playing === playbackActive) return;
  const starting = playing && playbackActive !== true;
  playbackActive = playing;
  if (starting) {
    playbackStartedAt = performance.now();
    generation += 1;
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
    }
    sendGeneration();
  }
  void invoke("set_film_playback_active", { playing }).catch(() => {
    /* backend not ready */
  });
}

/**
 * Ms left in the play-start grace period. `playing` is the component's store
 * value: child effects can run before Timeline has reported the change, so an
 * unreported play start counts as a full grace period.
 */
export function filmPlaybackGraceRemaining(playing: boolean) {
  if (!playing) return 0;
  if (playbackActive !== true) return FILM_PLAY_GRACE_MS;
  return Math.max(0, playbackStartedAt + FILM_PLAY_GRACE_MS - performance.now());
}

/* ------------------------------------------------------------------ */
/* Planning                                                            */
/* ------------------------------------------------------------------ */

/** CapCut-like media gaps (seconds) while zooming out. */
const MEDIA_GAPS = [0.5, 1, 2, 4, 8, 16, 30, 60, 120, 300];

/** Cells rendered and prefetched beyond each side of the viewport. */
export const FILM_OVERSCAN_CELLS = 2;
/** Cap on viewport cells per clip (overscan cells come on top). */
const MAX_VISIBLE_CELLS = 48;

export type FilmPlan = {
  times: number[];
  cellW: number;
  offsets: number[];
  /** Stable cell index within the clip (for React keys). */
  indices: number[];
  /** true = off-screen overscan cell (priority 2 prefetch), false = in viewport. */
  buffer: boolean[];
};

/**
 * CapCut filmstrip: each cell has a FIXED pixel width (gap × zoom), never stretched
 * across the whole clip. Returns the cells intersecting the viewport plus
 * FILM_OVERSCAN_CELLS on each side (clamped to the clip), so cells already exist
 * before native scrolling reveals them.
 */
export function planFilmstrip(
  widthPx: number,
  zoomPxPerSec: number,
  inPoint: number,
  outPoint: number,
  visiblePx?: { start: number; end: number },
): FilmPlan {
  const span = Math.max(0.05, outPoint - inPoint);
  const z = Math.max(0.05, zoomPxPerSec);
  const minCellPx = 48;

  let gap = MEDIA_GAPS[MEDIA_GAPS.length - 1];
  for (const g of MEDIA_GAPS) {
    if (g * z >= minCellPx) {
      gap = g;
      break;
    }
  }

  // Natural CapCut cell width = seconds × px/sec (readable thumbs, no smear)
  const cellW = Math.max(minCellPx, gap * z);
  const totalCells = Math.max(1, Math.ceil(span / gap));
  const maxIdx = Math.max(
    0,
    Math.min(totalCells - 1, Math.floor(Math.max(0, widthPx) / cellW)),
  );

  const clampIdx = (i: number) => Math.min(maxIdx, Math.max(0, i));
  const start = visiblePx ? visiblePx.start : 0;
  const end = visiblePx ? visiblePx.end : Math.min(widthPx, cellW * MAX_VISIBLE_CELLS);

  const first = clampIdx(Math.floor(start / cellW));
  const last = Math.min(
    clampIdx(Math.floor(end / cellW)),
    first + MAX_VISIBLE_CELLS - 1,
  );
  const lo = clampIdx(first - FILM_OVERSCAN_CELLS);
  const hi = clampIdx(last + FILM_OVERSCAN_CELLS);

  const plan: FilmPlan = { times: [], cellW, offsets: [], indices: [], buffer: [] };
  for (let i = lo; i <= hi; i++) {
    plan.times.push(inPoint + Math.min(span - 0.01, (i + 0.5) * gap));
    plan.offsets.push(i * cellW);
    plan.indices.push(i);
    plan.buffer.push(i < first || i > last);
  }
  return plan;
}

/* ------------------------------------------------------------------ */
/* Extraction                                                          */
/* ------------------------------------------------------------------ */

/** Mirrors `FilmFrameResult` in src-tauri/src/ffmpeg_engine.rs. */
type FilmFrameResult = {
  path: string | null;
  /** true = dropped because a newer generation exists (not a failure). */
  stale: boolean;
  /** Rust's current generation (authoritative). */
  generation: number;
};

const inflight = new Map<string, { gen: number; job: Promise<string | null> }>();

/**
 * FFmpeg JPEG film frame (HEVC-safe, nearest keyframe).
 * Returns null if the frame failed or the request was dropped as stale.
 */
export async function captureFilmFrame(
  path: string,
  time: number,
  opts: { fallbackPath?: string; generation?: number } = {},
): Promise<string | null> {
  if (!path) return null;
  const bucket = bucketOf(time);
  const hit = getCachedFrame(path, bucket);
  if (hit) return hit;

  const gen = opts.generation ?? generation;
  const key = cacheKey(path, bucket);
  const pending = inflight.get(key);
  // Reuse only a request from the same (or newer) generation: older ones may be
  // dropped by the backend and resolve to null.
  if (pending && pending.gen >= gen) return pending.job;

  const job = (async () => {
    try {
      const res = await invoke<FilmFrameResult>("extract_film_frame", {
        path,
        time: bucket,
        generation: gen,
        fallbackPath: opts.fallbackPath || null,
      });
      if (!res.path) {
        // Dropped by Rust as stale. Adopt Rust's generation if ours is behind so
        // the caller's retry (generation changed) re-requests with a valid one.
        const resynced = syncFilmGeneration(res.generation);
        filmDebug(
          resynced ? "stale (JS generation behind Rust, resynced)" : "stale",
          { path, time: bucket, sent: gen, rust: res.generation },
        );
        return null;
      }
      // Commit + re-render immediately (no decode gate: it delayed every pop-in).
      const url = convertFileSrc(res.path);
      cachePut(path, bucket, url);
      return url;
    } catch (e) {
      filmDebug("ffmpeg failed", { path, time: bucket, error: String(e) });
      return null;
    } finally {
      // Only clear our own entry (a newer generation may have replaced it).
      if (inflight.get(key)?.gen === gen) inflight.delete(key);
    }
  })();

  inflight.set(key, { gen, job });
  return job;
}

/* ------------------------------------------------------------------ */
/* Batch extraction (paused only)                                      */
/* ------------------------------------------------------------------ */

/** Mirrors FILM_BATCH_* in src-tauri/src/ffmpeg_engine.rs (Rust re-checks). */
const FILM_BATCH_MIN_FRAMES = 3;
const FILM_BATCH_MAX_SPAN = 120;
const FILM_BATCH_MAX_AVG_GAP = 4;

/** Close-together cells: one keyframe-range FFmpeg pass beats N launches. */
export function filmBatchEligible(times: number[]) {
  if (times.length < FILM_BATCH_MIN_FRAMES) return false;
  const sorted = [...times].sort((a, b) => a - b);
  const span = sorted[sorted.length - 1] - sorted[0];
  return (
    span <= FILM_BATCH_MAX_SPAN &&
    span / (sorted.length - 1) <= FILM_BATCH_MAX_AVG_GAP
  );
}

/** Mirrors `FilmBatchResult` in src-tauri/src/ffmpeg_engine.rs. */
type FilmBatchResult = {
  frames: { time: number; path: string }[];
  stale: boolean;
  generation: number;
};

/**
 * Fetch many cells of one source in one backend call. All returned frames are
 * committed together (subscribers re-render once per animation frame).
 * Registers each frame as in-flight so single-frame requests for the same cells
 * (e.g. another clip of the same file) join this batch instead of duplicating it.
 * Resolves true if Rust dropped part of the batch as stale.
 */
export async function captureFilmBatch(
  path: string,
  times: number[],
  opts: { fallbackPath?: string; generation?: number } = {},
): Promise<boolean> {
  if (!path) return false;
  const gen = opts.generation ?? generation;
  const buckets = [...new Set(times.map(bucketOf))]
    .filter((b) => {
      if (getCachedFrame(path, b)) return false;
      const pending = inflight.get(cacheKey(path, b));
      return !(pending && pending.gen >= gen);
    })
    .sort((a, b) => a - b);
  if (!buckets.length) return false;

  const batch = invoke<FilmBatchResult>("extract_film_batch", {
    path,
    fallbackPath: opts.fallbackPath || null,
    times: buckets,
    generation: gen,
  })
    .then((res) => {
      for (const f of res.frames) {
        cachePut(path, bucketOf(f.time), convertFileSrc(f.path));
      }
      if (res.stale) {
        const resynced = syncFilmGeneration(res.generation);
        filmDebug(resynced ? "batch stale (resynced)" : "batch stale", {
          path,
          asked: buckets.length,
          got: res.frames.length,
        });
      }
      return res;
    })
    .catch((e) => {
      filmDebug("batch failed", { path, asked: buckets.length, error: String(e) });
      return null;
    });

  for (const b of buckets) {
    const key = cacheKey(path, b);
    const job = batch.then(() => byPath.get(path)?.get(b) ?? null);
    inflight.set(key, { gen, job });
    void job.finally(() => {
      if (inflight.get(key)?.gen === gen) inflight.delete(key);
    });
  }

  const res = await batch;
  return !!res?.stale;
}

export function filmCellCount(widthPx: number, cellW = 56): number {
  return Math.max(1, Math.min(48, Math.ceil(widthPx / cellW)));
}
