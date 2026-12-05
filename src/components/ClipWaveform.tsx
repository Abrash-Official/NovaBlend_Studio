import { useEffect, useMemo, useRef, useState } from "react";
import {
  getWaveformWindow,
  WAVE_BUCKETS_PER_WINDOW,
  WAVE_WINDOW_SEC,
} from "../lib/waveform";

type Props = {
  path: string;
  width: number;
  height: number;
  mode?: "fill" | "overlay";
  color?: string;
  peakColor?: string;
  inPoint?: number;
  outPoint?: number;
  mediaDuration?: number;
  amplitude?: number;
  className?: string;
  clipLeftPx?: number;
  scrollLeft?: number;
  viewportWidth?: number;
  zoom?: number;
};

type Chunk = { start: number; dur: number; peaks: Float32Array };

/** Spacing of the CapCut-style bars, in CSS px. */
const BAR_PITCH = 2.6;
/** Quietest level drawn (dB below full scale); 0 dB fills the height. */
const FLOOR_DB = 60;

/** Loudest level inside each bar's time slice (no peaks skipped). */
function densePeaks(
  chunks: Chunk[],
  mediaStart: number,
  mediaEnd: number,
  barCount: number,
): { peaks: Float32Array; known: Uint8Array } {
  const peaks = new Float32Array(barCount);
  const known = new Uint8Array(barCount);
  const span = Math.max(0.05, mediaEnd - mediaStart);
  for (const c of chunks) {
    const n = c.peaks.length;
    if (!n) continue;
    const per = Math.min(WAVE_WINDOW_SEC, c.dur) / n;
    for (let i = 0; i < barCount; i++) {
      const t0 = mediaStart + (i / barCount) * span;
      const t1 = mediaStart + ((i + 1) / barCount) * span;
      if (t1 <= c.start || t0 >= c.start + Math.min(WAVE_WINDOW_SEC, c.dur)) continue;
      let a = Math.floor((t0 - c.start) / per);
      let b = Math.ceil((t1 - c.start) / per);
      a = Math.max(0, Math.min(n - 1, a));
      b = Math.max(a + 1, Math.min(n, b));
      let m = peaks[i];
      for (let j = a; j < b; j++) if (c.peaks[j] > m) m = c.peaks[j];
      peaks[i] = m;
      known[i] = 1;
    }
  }
  return { peaks, known };
}

/** 0..1 bar height for a linear level, on a dB scale like CapCut. */
function levelToHeight(level: number) {
  if (level <= 0.00001) return 0;
  const db = 20 * Math.log10(level);
  return Math.max(0, Math.min(1, (db + FLOOR_DB) / FLOOR_DB));
}

export function ClipWaveform({
  path,
  width,
  height,
  mode = "fill",
  color = "rgba(96, 170, 255, 0.95)",
  peakColor = "rgba(255, 140, 70, 0.95)",
  inPoint = 0,
  outPoint,
  mediaDuration,
  amplitude = 1,
  className,
  clipLeftPx = 0,
  scrollLeft = 0,
  viewportWidth = 800,
  zoom = 40,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [chunks, setChunks] = useState<Chunk[]>([]);
  /** Bumped to re-request windows whose read failed (never drawn as silence). */
  const [retry, setRetry] = useState(0);

  const out = outPoint ?? mediaDuration ?? inPoint + 1;

  const view = useMemo(() => {
    const localStart = Math.max(0, scrollLeft - clipLeftPx);
    const localEnd = localStart + Math.max(120, viewportWidth);
    const drawW = Math.min(width, Math.max(120, viewportWidth + 80));
    const mediaStart = inPoint + localStart / Math.max(0.05, zoom);
    const mediaEnd = inPoint + localEnd / Math.max(0.05, zoom);
    const z = Math.max(0.05, zoom);
    return {
      localStart,
      drawW,
      // Exact media time at the canvas' left / right edge (for drawing).
      drawT0: inPoint + localStart / z,
      drawT1: inPoint + (localStart + drawW) / z,
      mediaStart: Math.max(inPoint, Math.min(out, mediaStart) - 0.5),
      mediaEnd: Math.max(inPoint, Math.min(out, mediaEnd) + 0.5),
    };
  }, [scrollLeft, clipLeftPx, viewportWidth, width, inPoint, out, zoom]);

  // On screen = the clip overlaps the timeline's visible range. Computed from
  // the timeline's own scroll numbers: IntersectionObserver reported "not
  // visible" for on-screen clips in this WebView, so windows never loaded.
  const visible =
    clipLeftPx + width > scrollLeft - 80 &&
    clipLeftPx < scrollLeft + Math.max(120, viewportWidth) + 80;

  useEffect(() => {
    if (!path || width < 8 || !visible) return;
    let cancelled = false;

    const win = WAVE_WINDOW_SEC;
    const starts: number[] = [];
    for (
      let t = Math.floor(view.mediaStart / win) * win;
      t < view.mediaEnd;
      t += win
    ) {
      if (t + 0.01 >= inPoint && t < out) starts.push(Math.max(inPoint, t));
    }
    if (!starts.length) starts.push(Math.max(inPoint, view.mediaStart));
    const limited = starts.slice(0, 3);

    // At least one bucket per drawn bar; power of two so small zoom changes
    // reuse the cached peaks.
    const want = Math.max(WAVE_BUCKETS_PER_WINDOW, Math.round((win * zoom) / BAR_PITCH));
    const buckets = Math.min(4096, 2 ** Math.ceil(Math.log2(want)));

    let retryTimer = 0;
    void (async () => {
      let failed = false;
      for (const start of limited) {
        if (cancelled) return;
        const dur = Math.min(win, out - start);
        try {
          const peaks = await getWaveformWindow(path, start, dur, buckets);
          if (cancelled) return;
          setChunks((prev) => {
            const next = prev.filter((c) => Math.abs(c.start - start) > 0.01);
            next.push({ start, dur, peaks });
            return next;
          });
        } catch {
          // Leave this window "not loaded" (no fake flat line) and try again.
          failed = true;
        }
      }
      if (failed && !cancelled && retry < 8) {
        retryTimer = window.setTimeout(() => setRetry((n) => n + 1), Math.min(30000, 3000 * (retry + 1)));
      }
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
    };
  }, [path, width, visible, inPoint, out, view.mediaStart, view.mediaEnd, zoom, retry]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || view.drawW < 4 || height < 4) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.floor(view.drawW * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    canvas.style.width = `${view.drawW}px`;
    canvas.style.height = `${height}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, view.drawW, height);

    const barCount = Math.max(32, Math.min(1600, Math.round(view.drawW / BAR_PITCH)));
    const { peaks, known } = densePeaks(chunks, view.drawT0, view.drawT1, barCount);
    const vol = Math.max(0, amplitude);
    const pitch = view.drawW / barCount;
    const barW = Math.max(1, pitch - 0.7);
    const hasReal = known.some((k) => k === 1);

    if (!hasReal) {
      ctx.globalAlpha = 0.35;
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(0, height - 1.5);
      ctx.lineTo(view.drawW, height - 1.5);
      ctx.stroke();
      ctx.globalAlpha = 1;
      return;
    }

    // Bars grow UP from the bottom (CapCut). Height = loudness in dB after the
    // clip volume; parts pushed past 0 dB (would clip) get an orange tip.
    const maxH = height - 2;
    const tipH = Math.max(1.5, Math.min(3, height * 0.08));
    ctx.fillStyle = color;
    ctx.globalAlpha = mode === "overlay" ? 0.92 : 0.95;
    const hot: number[] = [];
    for (let i = 0; i < barCount; i++) {
      if (!known[i]) continue;
      const level = peaks[i] * vol;
      const h = Math.max(1, levelToHeight(level) * maxH);
      const x = i * pitch;
      ctx.fillRect(x, height - h, barW, h);
      if (level > 1) hot.push(x);
    }
    if (hot.length) {
      ctx.fillStyle = peakColor;
      for (const x of hot) ctx.fillRect(x, height - maxH, barW, tipH);
    }
    ctx.globalAlpha = 1;
  }, [
    chunks,
    view,
    height,
    mode,
    color,
    peakColor,
    amplitude,
  ]);

  if (!path || width < 8) return null;

  return (
    <div
      ref={hostRef}
      style={{
        position: "absolute",
        left: Math.max(0, view.localStart),
        width: view.drawW,
        height,
        pointerEvents: "none",
        overflow: "hidden",
      }}
    >
      <canvas
        ref={canvasRef}
        className={className}
        style={{
          display: "block",
          width: view.drawW,
          height,
          pointerEvents: "none",
          background: "transparent",
        }}
      />
    </div>
  );
}
