import { useEffect, useMemo, useRef, useState } from "react";
import {
  anyCachedFrame,
  captureFilmBatch,
  captureFilmFrame,
  filmBatchEligible,
  currentFilmGeneration,
  filmDebug,
  filmFetchSettings,
  filmPlaybackGraceRemaining,
  getCachedFrame,
  nearestCachedFrame,
  planFilmstrip,
  subscribeFrames,
} from "../lib/filmstrip";
import { useEditorStore } from "../store/editorStore";

type Props = {
  path: string;
  width: number;
  height: number;
  inPoint: number;
  outPoint: number;
  zoom: number;
  clipLeftPx: number;
  scrollLeft: number;
  viewportWidth: number;
  fallbackThumb?: string;
  /** Original media file. Used past `primaryMaxTime` and if `path` has no frame. */
  fallbackPath?: string;
  /** Last source time `path` covers (e.g. ~60s HEVC head proxy). */
  primaryMaxTime?: number;
};

export function ClipFilmstrip({
  path,
  width,
  height,
  inPoint,
  outPoint,
  zoom,
  clipLeftPx,
  scrollLeft,
  viewportWidth,
  fallbackThumb,
  fallbackPath,
  primaryMaxTime,
}: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(true);
  // Frames live in the shared LRU cache; this only forces a re-render on arrival.
  const [, setLoaded] = useState(0);
  // Playback-first: throttle new extraction while the preview plays. Pausing
  // re-runs the fetch effect below, so cells left as placeholders fill in.
  const isPlaying = useEditorStore((s) => s.isPlaying);

  const visiblePx = useMemo(() => {
    const start = scrollLeft - clipLeftPx;
    const end = start + Math.max(160, viewportWidth);
    return { start, end };
  }, [scrollLeft, clipLeftPx, viewportWidth]);

  const plan = useMemo(
    () => planFilmstrip(width, zoom, inPoint, outPoint, visiblePx),
    [width, zoom, inPoint, outPoint, visiblePx],
  );

  /** Which file to read a given source time from. */
  const sourceFor = useMemo(() => {
    const limit = primaryMaxTime;
    return (t: number) =>
      limit !== undefined && fallbackPath && t > limit ? fallbackPath : path;
  }, [path, fallbackPath, primaryMaxTime]);

  // Re-render when any frame for this clip's sources is cached, whoever fetched
  // it. Coalesced to one render per animation frame. Not an effect dependency,
  // so arrivals never cancel the fetch batch below.
  useEffect(() => {
    let raf = 0;
    const unsubscribe = subscribeFrames([path, fallbackPath ?? ""], () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setLoaded((n) => n + 1);
      });
    });
    return () => {
      unsubscribe();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [path, fallbackPath]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) setVisible(e.isIntersecting);
      },
      { root: null, rootMargin: "100px", threshold: 0 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!path || width < 12 || height < 8 || !visible) return;

    const {
      concurrency,
      debounceMs,
      prefetch,
      prefetchConcurrency,
      prefetchDelayMs,
    } = filmFetchSettings(isPlaying);

    // Priority 1: viewport cells. Priority 2: overscan buffer (paused only).
    const center = (visiblePx.start + visiblePx.end) / 2;
    const dist = (i: number) =>
      Math.abs(plan.offsets[i] + plan.cellW / 2 - center);
    const missingWhere = (isBuffer: boolean) =>
      plan.times
        .map((t, i) => ({ t, i }))
        .filter(
          ({ t, i }) =>
            plan.buffer[i] === isBuffer && !getCachedFrame(sourceFor(t), t),
        )
        // Center of the viewport first, then outwards.
        .sort((a, b) => dist(a.i) - dist(b.i));

    const missing = missingWhere(false);
    const missingBuffer = prefetch ? missingWhere(true) : [];
    if (!missing.length && !missingBuffer.length) return;

    // First frames for a clip load immediately; while scrolling / zooming, wait
    // for the motion to settle so throwaway requests never reach the backend.
    const hasAnyFrame =
      !!nearestCachedFrame(path, inPoint) ||
      (!!fallbackPath && !!nearestCachedFrame(fallbackPath, inPoint));
    // Never inside the play-start grace period (preview gets the machine first).
    const delay = Math.max(
      hasAnyFrame ? debounceMs : 0,
      filmPlaybackGraceRemaining(isPlaying),
    );

    let alive = true;

    /** Fetch `queue` at `generation` with up to `limit` in flight; resolves when drained. */
    const runQueue = (
      queue: { t: number }[],
      limit: number,
      generation: number,
    ) => {
      let next = 0;
      const worker = async () => {
        while (alive && next < queue.length) {
          const { t } = queue[next++];
          const src = sourceFor(t);
          // Re-render happens through subscribeFrames when the frame is cached.
          await captureFilmFrame(src, t, {
            generation,
            fallbackPath: src === path ? fallbackPath : undefined,
          });
        }
      };
      const n = Math.min(limit, queue.length);
      return Promise.all(Array.from({ length: n }, () => worker()));
    };

    /**
     * Fill one priority tier. Requests dropped as stale come back null and are
     * never cached, so if the generation moved while this effect stayed alive (no
     * re-plan happened), ask again with the current generation. Real failures
     * (same generation) are not retried.
     */
    /**
     * Paused only: one batch call per source file for close-together cells
     * (Rust opens the file once per chunk instead of once per cell). Sources
     * whose cells are too few / far apart are left to the single-frame path.
     */
    const runBatches = (queue: { t: number }[], generation: number) => {
      const bySource = new Map<string, number[]>();
      for (const { t } of queue) {
        const src = sourceFor(t);
        const list = bySource.get(src) ?? [];
        list.push(t);
        bySource.set(src, list);
      }
      const jobs: Promise<boolean>[] = [];
      for (const [src, times] of bySource) {
        if (!filmBatchEligible(times)) continue;
        jobs.push(
          captureFilmBatch(src, times, {
            generation,
            fallbackPath: src === path ? fallbackPath : undefined,
          }),
        );
      }
      return Promise.all(jobs);
    };

    const fill = async (isBuffer: boolean, limit: number) => {
      let queue = isBuffer ? missingBuffer : missing;
      for (let pass = 0; pass < 3 && alive && queue.length; pass++) {
        const generation = currentFilmGeneration();
        // Visible cells while paused: batch first, singles only for what's left.
        // Playback keeps the throttled single-frame path (1 idle worker).
        if (!isBuffer && !isPlaying) {
          await runBatches(queue, generation);
          if (!alive) return;
          if (currentFilmGeneration() !== generation) {
            queue = missingWhere(isBuffer);
            continue;
          }
          queue = queue.filter(({ t }) => !getCachedFrame(sourceFor(t), t));
        }
        await runQueue(queue, limit, generation);
        if (!alive || currentFilmGeneration() === generation) return;
        queue = missingWhere(isBuffer);
      }
    };

    const timer = setTimeout(() => {
      void (async () => {
        await fill(false, concurrency);
        if (alive) {
          const left = missingWhere(false);
          if (left.length) {
            filmDebug("visible cells still missing after fill", {
              path,
              count: left.length,
              times: left.map(({ t }) => +t.toFixed(1)),
              generation: currentFilmGeneration(),
            });
          }
        }
        // Buffer only after every viewport cell has finished (loaded or failed).
        // A scroll/zoom/play change re-runs this effect (alive = false) and the
        // backend drops these requests once their generation is stale.
        if (!alive || !prefetch || !missingBuffer.length) return;
        // Let the viewport settle first; a small scroll then finds free slots.
        await new Promise((r) => setTimeout(r, prefetchDelayMs));
        if (!alive) return;
        await fill(true, prefetchConcurrency);
      })();
    }, delay);

    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [
    path,
    fallbackPath,
    sourceFor,
    inPoint,
    width,
    height,
    visible,
    plan,
    visiblePx,
    isPlaying,
  ]);

  if (!path || width < 12) return null;

  /**
   * 1) exact cached frame (sharp), 2) nearest cached frame of this clip at any
   * distance (blurred), 3) Media Bin thumbnail (blurred).
   */
  const frameFor = (t: number): { src?: string; exact: boolean } => {
    const src = sourceFor(t);
    const exact = getCachedFrame(src, t);
    if (exact) return { src: exact, exact: true };
    const near =
      nearestCachedFrame(src, t) ||
      nearestCachedFrame(path, t) ||
      (fallbackPath ? nearestCachedFrame(fallbackPath, t) : undefined) ||
      fallbackThumb;
    return { src: near, exact: false };
  };

  // Blurred backdrop under every cell: covers strip area that native scrolling
  // reveals before React has rendered cells for it, so it is never black.
  const backdrop =
    fallbackThumb ||
    anyCachedFrame(path) ||
    (fallbackPath ? anyCachedFrame(fallbackPath) : undefined);

  return (
    <div ref={hostRef} className="tl-filmstrip-strip" style={{ height, width }}>
      {backdrop && (
        <div
          className="tl-filmstrip-backdrop"
          style={{ backgroundImage: `url(${backdrop})` }}
        />
      )}
      <div className="tl-filmstrip-cells" style={{ width, height }}>
        {plan.times.map((t, i) => {
          const { src, exact } = frameFor(t);
          return (
            <div
              // Stable per cell index: the <img> survives scrolls and only swaps src.
              key={plan.indices[i]}
              className="tl-filmstrip-cell"
              style={{
                left: plan.offsets[i],
                width: plan.cellW,
                height: "100%",
              }}
            >
              {src ? (
                <img
                  src={src}
                  alt=""
                  draggable={false}
                  className={exact ? undefined : "tl-film-approx"}
                />
              ) : (
                <div className="tl-filmstrip-cell-ph" />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
