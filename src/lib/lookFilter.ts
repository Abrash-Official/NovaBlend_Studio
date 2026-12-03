/**
 * Filter / effect "looks", described ONCE as a list of colour operations so the
 * preview, the library cards and the export all produce the same picture:
 *  - preview + cards: CSS filter functions (GPU, cheap)
 *  - export: the same math in FFmpeg (lutrgb for brightness/contrast,
 *    colorchannelmixer with the exact CSS colour matrices for the rest)
 * Vignette uses FFmpeg's own formula (cos⁴ falloff) everywhere: the vignette
 * filter on export, an identical radial gradient overlay in the preview.
 */
import type { ClipEffects } from "../types/editor";

export type LookOp =
  | { t: "brightness"; v: number }
  | { t: "contrast"; v: number }
  | { t: "saturate"; v: number }
  | { t: "hue"; v: number } // degrees
  | { t: "sepia"; v: number }
  | { t: "gray"; v: number }
  | { t: "blur"; v: number }; // px in the preview

type LookFx = Pick<
  ClipEffects,
  "brightness" | "contrast" | "saturation" | "sharpness" | "temperature" | "tint" | "softBlur" | "vignetteAmount"
> & { lookIntensity?: number };

export function lookK(fx: { lookIntensity?: number }) {
  const k = fx.lookIntensity ?? 1;
  return Number.isFinite(k) ? Math.max(0, Math.min(1.5, k)) : 1;
}

/** Signature part of each look (on top of the tunable sliders), at strength k. */
function signature(effect: string, k: number): LookOp[] {
  switch (effect) {
    case "grayscale":
    case "noir":
      return [{ t: "gray", v: k }];
    case "sepia":
      return [{ t: "sepia", v: 0.75 * k }];
    case "teal_orange":
      return [{ t: "sepia", v: 0.12 * k }];
    case "cyberpunk":
      return [{ t: "hue", v: 12 * k }];
    case "warm_glow":
      return [{ t: "sepia", v: 0.22 * k }];
    case "vhs":
      return [
        { t: "contrast", v: 1 + 0.05 * k },
        { t: "hue", v: 4 * k },
      ];
    case "bloom":
      return [
        { t: "brightness", v: 1 + 0.04 * k },
        { t: "blur", v: 0.25 * k },
      ];
    default:
      return [];
  }
}

export function lookOps(effect: string, fx: LookFx): LookOp[] {
  const k = lookK(fx);
  const sharpBoost = 1 + Math.max(0, fx.sharpness || 0) * 0.12;
  const hue = (fx.temperature || 0) * 28 + (fx.tint || 0) * 18;
  const ops: LookOp[] = [
    { t: "brightness", v: 1 + (fx.brightness || 0) },
    { t: "contrast", v: (fx.contrast ?? 1) * sharpBoost },
    { t: "saturate", v: fx.saturation ?? 1 },
  ];
  if (Math.abs(hue) > 0.5) ops.push({ t: "hue", v: hue });
  if ((fx.softBlur || 0) > 0.05) ops.push({ t: "blur", v: Math.min(12, fx.softBlur) });
  if (effect === "sharpen") ops.push({ t: "contrast", v: 1 + (fx.sharpness || 0) * 0.08 * k });
  ops.push(...signature(effect, k));
  return ops;
}

export function lookCss(ops: LookOp[]): string {
  return ops
    .map((o) => {
      switch (o.t) {
        case "brightness":
          return `brightness(${o.v.toFixed(4)})`;
        case "contrast":
          return `contrast(${o.v.toFixed(4)})`;
        case "saturate":
          return `saturate(${o.v.toFixed(4)})`;
        case "hue":
          return `hue-rotate(${o.v.toFixed(2)}deg)`;
        case "sepia":
          return `sepia(${o.v.toFixed(4)})`;
        case "gray":
          return `grayscale(${o.v.toFixed(4)})`;
        case "blur":
          return `blur(${o.v.toFixed(2)}px)`;
      }
    })
    .join(" ");
}

// ---------------------------------------------------------------- vignette

/** Vignette angles (radians) for FFmpeg's vignette filter, in order. */
export function vignetteAngles(effect: string, fx: LookFx): number[] {
  const out: number[] = [];
  if (effect === "vignette") out.push((Math.PI / 4) * Math.min(1, lookK(fx)));
  if ((fx.vignetteAmount || 0) > 0.02) {
    out.push((Math.PI / 4) * Math.max(0.05, Math.min(1, fx.vignetteAmount)));
  }
  return out.filter((a) => a > 0.001);
}

/**
 * Radial gradient matching FFmpeg's vignette: factor cos(angle·d)^4, where d is
 * the distance from the centre divided by the half diagonal (CSS "circle
 * farthest-corner" uses exactly that radius). Several angles multiply.
 */
export function vignetteGradient(angles: number[]): string | null {
  if (!angles.length) return null;
  const stops: string[] = [];
  const N = 10;
  for (let i = 0; i <= N; i++) {
    const d = i / N;
    let f = 1;
    for (const a of angles) {
      const c = Math.cos(a * d);
      f *= c * c * c * c;
    }
    stops.push(`rgba(0,0,0,${(1 - f).toFixed(3)}) ${(d * 100).toFixed(0)}%`);
  }
  return `radial-gradient(circle farthest-corner at 50% 50%, ${stops.join(", ")})`;
}

// ------------------------------------------------------------------ export

type M3 = number[]; // row-major 3x3

const ID: M3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const mul = (a: M3, b: M3): M3 => {
  const r: number[] = [];
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      r.push(a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j]);
  return r;
};
const lerpM = (a: M3, b: M3, t: number): M3 => a.map((v, i) => v + (b[i] - v) * t);

/** The exact colour matrices of the CSS Filter Effects spec. */
function opMatrix(o: LookOp): M3 | null {
  switch (o.t) {
    case "saturate": {
      const s = o.v;
      return [
        0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s,
        0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s,
        0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s,
      ];
    }
    case "hue": {
      const a = (o.v * Math.PI) / 180;
      const c = Math.cos(a);
      const s = Math.sin(a);
      return [
        0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
        0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283,
        0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072,
      ];
    }
    case "sepia":
      return lerpM(ID, [0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131], Math.min(1, o.v));
    case "gray":
      return lerpM(ID, [0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722], Math.min(1, o.v));
    default:
      return null;
  }
}

const f4 = (v: number) => (Math.abs(v) < 1e-6 ? "0" : v.toFixed(5));

/**
 * FFmpeg filter chain equal to the CSS of `lookOps` (+ vignette).
 * `blurScale` converts preview blur px into export pixels.
 */
export function lookFfmpegChain(effect: string, fx: LookFx, blurScale = 2): string {
  const ops = lookOps(effect, fx);
  const parts: string[] = [];
  let pending: M3 | null = null;
  const flush = () => {
    if (!pending) return;
    const m = pending;
    pending = null;
    if (m.every((v, i) => Math.abs(v - ID[i]) < 1e-5)) return;
    parts.push(
      `colorchannelmixer=rr=${f4(m[0])}:rg=${f4(m[1])}:rb=${f4(m[2])}:gr=${f4(m[3])}:gg=${f4(m[4])}:gb=${f4(m[5])}:br=${f4(m[6])}:bg=${f4(m[7])}:bb=${f4(m[8])}`,
    );
  };
  for (const o of ops) {
    const m = opMatrix(o);
    if (m) {
      // CSS applies functions left to right: new = M · current.
      pending = mul(m, pending ?? ID);
      continue;
    }
    flush();
    if (o.t === "brightness" && Math.abs(o.v - 1) > 1e-4) {
      const e = `clip(val*${f4(o.v)},0,255)`;
      parts.push(`lutrgb=r='${e}':g='${e}':b='${e}'`);
    } else if (o.t === "contrast" && Math.abs(o.v - 1) > 1e-4) {
      const e = `clip((val-127.5)*${f4(o.v)}+127.5,0,255)`;
      parts.push(`lutrgb=r='${e}':g='${e}':b='${e}'`);
    } else if (o.t === "blur" && o.v > 0.01) {
      parts.push(`gblur=sigma=${(o.v * blurScale).toFixed(2)}`);
    }
  }
  flush();
  for (const a of vignetteAngles(effect, fx)) parts.push(`vignette=${a.toFixed(5)}`);
  return parts.join(",");
}
