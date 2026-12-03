/**
 * Colour grading model + maths shared by the WebGL preview and the FFmpeg export.
 *
 * Every per-pixel colour operation (auto adjust, colour correction, colour match,
 * LUT, basic adjust, colour wheels, HSL, curves) is baked into ONE 3D LUT:
 *   - preview: uploaded as a 3D texture and sampled in a fragment shader
 *   - export:  written as a .cube file and applied with FFmpeg `lut3d`
 * so the preview and the exported file use the exact same numbers.
 *
 * Spatial operations (sharpen, clarity, particles, vignette, mask) can't live in
 * a LUT; they use matching shader code and FFmpeg filters (see gradeExportParams).
 */

import { readFile, readTextFile } from "@tauri-apps/plugin-fs";

/* ------------------------------------------------------------------------ */
/* Model                                                                     */
/* ------------------------------------------------------------------------ */

export type Rgb = [number, number, number];

export const HSL_BANDS = [
  { id: "red", label: "Red", hue: 0, swatch: "#e5484d" },
  { id: "orange", label: "Orange", hue: 30, swatch: "#f08c2e" },
  { id: "yellow", label: "Yellow", hue: 60, swatch: "#f2d43d" },
  { id: "green", label: "Green", hue: 120, swatch: "#46b45a" },
  { id: "cyan", label: "Cyan", hue: 180, swatch: "#35c8d4" },
  { id: "blue", label: "Blue", hue: 225, swatch: "#3f6fe0" },
  { id: "purple", label: "Purple", hue: 270, swatch: "#8b55e0" },
  { id: "magenta", label: "Magenta", hue: 315, swatch: "#d946b4" },
] as const;

export type HslBand = (typeof HSL_BANDS)[number]["id"];

export interface HslValue {
  /** Hue shift, -100…100 (±30°) */
  h: number;
  /** Saturation, -100…100 */
  s: number;
  /** Lightness, -100…100 */
  l: number;
}

/** Curve control point [x, y], both 0…1. */
export type CurvePoint = [number, number];
export type CurveChannel = "master" | "red" | "green" | "blue";

export interface WheelValue {
  /** Puck position inside the unit disc (x right, y up). */
  x: number;
  y: number;
  /** Brightness slider, -100…100 */
  lum: number;
}
export type WheelId = "lift" | "gamma" | "gain" | "offset";

export type GradeMaskShape = "none" | "linear" | "mirror" | "circle" | "rectangle";

export interface AutoParams {
  black: Rgb;
  white: Rgb;
  gamma: number;
}

export interface AdjustValues {
  temp: number;
  tint: number;
  saturation: number;
  exposure: number;
  contrast: number;
  highlights: number;
  shadows: number;
  whites: number;
  blacks: number;
  brilliance: number;
  sharpen: number;
  clarity: number;
  particles: number;
  fade: number;
  vignette: number;
}

export interface ColorGrade {
  version: 1;
  auto: { enabled: boolean; intensity: number; params: AutoParams | null };
  correction: { enabled: boolean; intensity: number; gains: Rgb | null };
  match: {
    enabled: boolean;
    intensity: number;
    gain: Rgb | null;
    offset: Rgb | null;
    /** Reference frame statistics (kept so the match can be recomputed) */
    ref?: { mean: Rgb; std: Rgb };
    /** Small JPEG data URL of the reference frame */
    thumb?: string;
    label?: string;
  };
  lut: {
    enabled: boolean;
    /** "none" | built-in look id | "file" */
    id: string;
    path?: string;
    name?: string;
    intensity: number;
    protectSkin: boolean;
  };
  adjust: { enabled: boolean } & AdjustValues;
  hsl: { enabled: boolean; bands: Record<HslBand, HslValue> };
  curves: { enabled: boolean } & Record<CurveChannel, CurvePoint[]>;
  wheels: { enabled: boolean } & Record<WheelId, WheelValue>;
  mask: {
    shape: GradeMaskShape;
    /** Centre, 0…1 of the frame */
    x: number;
    y: number;
    /** Size, 0…1 of frame width / height */
    w: number;
    h: number;
    /** Degrees */
    rotation: number;
    /** 0…100 */
    feather: number;
    invert: boolean;
  };
}

export const ADJUST_DEFAULTS: AdjustValues = {
  temp: 0,
  tint: 0,
  saturation: 0,
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  brilliance: 0,
  sharpen: 0,
  clarity: 0,
  particles: 0,
  fade: 0,
  vignette: 0,
};

const IDENTITY_CURVE: CurvePoint[] = [
  [0, 0],
  [1, 1],
];

const ZERO_WHEEL: WheelValue = { x: 0, y: 0, lum: 0 };

function emptyBands(): Record<HslBand, HslValue> {
  const out = {} as Record<HslBand, HslValue>;
  for (const b of HSL_BANDS) out[b.id] = { h: 0, s: 0, l: 0 };
  return out;
}

export function defaultGrade(): ColorGrade {
  return {
    version: 1,
    auto: { enabled: false, intensity: 80, params: null },
    correction: { enabled: false, intensity: 80, gains: null },
    match: { enabled: false, intensity: 80, gain: null, offset: null },
    lut: { enabled: false, id: "none", intensity: 100, protectSkin: false },
    adjust: { enabled: true, ...ADJUST_DEFAULTS },
    hsl: { enabled: true, bands: emptyBands() },
    curves: {
      enabled: true,
      master: IDENTITY_CURVE.map((p) => [...p] as CurvePoint),
      red: IDENTITY_CURVE.map((p) => [...p] as CurvePoint),
      green: IDENTITY_CURVE.map((p) => [...p] as CurvePoint),
      blue: IDENTITY_CURVE.map((p) => [...p] as CurvePoint),
    },
    wheels: {
      enabled: true,
      lift: { ...ZERO_WHEEL },
      gamma: { ...ZERO_WHEEL },
      gain: { ...ZERO_WHEEL },
      offset: { ...ZERO_WHEEL },
    },
    mask: {
      shape: "none",
      x: 0.5,
      y: 0.5,
      w: 0.5,
      h: 0.5,
      rotation: 0,
      feather: 20,
      invert: false,
    },
  };
}

/** Fill in any fields missing from older / partial saved grades. */
export function normalizeGrade(g?: Partial<ColorGrade> | null): ColorGrade {
  const d = defaultGrade();
  if (!g) return d;
  return {
    version: 1,
    auto: { ...d.auto, ...(g.auto || {}) },
    correction: { ...d.correction, ...(g.correction || {}) },
    match: { ...d.match, ...(g.match || {}) },
    lut: { ...d.lut, ...(g.lut || {}) },
    adjust: { ...d.adjust, ...(g.adjust || {}) },
    hsl: {
      enabled: g.hsl?.enabled ?? true,
      bands: { ...d.hsl.bands, ...(g.hsl?.bands || {}) },
    },
    curves: { ...d.curves, ...(g.curves || {}) },
    wheels: { ...d.wheels, ...(g.wheels || {}) },
    mask: { ...d.mask, ...(g.mask || {}) },
  };
}

const normCache = new WeakMap<object, ColorGrade>();
/** normalizeGrade, memoised per stored grade object (grades are immutable). */
export function normalizeGradeCached(g?: Partial<ColorGrade> | null): ColorGrade {
  if (!g) return defaultGrade();
  let n = normCache.get(g);
  if (!n) {
    n = normalizeGrade(g);
    normCache.set(g, n);
  }
  return n;
}

/* ------------------------------------------------------------------------ */
/* Activity checks                                                           */
/* ------------------------------------------------------------------------ */

function curveIsIdentity(pts: CurvePoint[]): boolean {
  if (!pts || pts.length < 2) return true;
  return pts.every((p) => Math.abs(p[0] - p[1]) < 1e-4);
}

function wheelIsZero(w: WheelValue): boolean {
  return Math.hypot(w.x, w.y) < 1e-3 && Math.abs(w.lum) < 1e-3;
}

const POINT_ADJUST_KEYS: (keyof AdjustValues)[] = [
  "temp",
  "tint",
  "saturation",
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "whites",
  "blacks",
  "brilliance",
  "fade",
];

function hasPointOps(g: ColorGrade): boolean {
  if (g.auto.enabled && g.auto.params && g.auto.intensity > 0) return true;
  if (g.correction.enabled && g.correction.gains && g.correction.intensity > 0) return true;
  if (g.match.enabled && g.match.gain && g.match.offset && g.match.intensity > 0) return true;
  if (g.lut.enabled && g.lut.id !== "none" && g.lut.intensity > 0) return true;
  if (g.adjust.enabled && POINT_ADJUST_KEYS.some((k) => Math.abs(g.adjust[k]) > 0.01)) {
    return true;
  }
  if (g.wheels.enabled && !(["lift", "gamma", "gain", "offset"] as WheelId[]).every((w) => wheelIsZero(g.wheels[w]))) {
    return true;
  }
  if (
    g.hsl.enabled &&
    HSL_BANDS.some((b) => {
      const v = g.hsl.bands[b.id];
      return v && (Math.abs(v.h) > 0.01 || Math.abs(v.s) > 0.01 || Math.abs(v.l) > 0.01);
    })
  ) {
    return true;
  }
  if (
    g.curves.enabled &&
    !(["master", "red", "green", "blue"] as CurveChannel[]).every((c) => curveIsIdentity(g.curves[c]))
  ) {
    return true;
  }
  return false;
}

function hasSpatialOps(g: ColorGrade): boolean {
  if (!g.adjust.enabled) return false;
  return (
    g.adjust.sharpen > 0.01 ||
    g.adjust.clarity > 0.01 ||
    g.adjust.particles > 0.01 ||
    Math.abs(g.adjust.vignette) > 0.01
  );
}

/** True when this grade changes the image at all (so the GPU path is needed). */
export function gradeIsActive(g?: Partial<ColorGrade> | null): boolean {
  if (!g) return false;
  const n = normalizeGradeCached(g);
  return hasPointOps(n) || hasSpatialOps(n);
}

/* ------------------------------------------------------------------------ */
/* Small maths helpers                                                       */
/* ------------------------------------------------------------------------ */

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function srgbToLin(v: number): number {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
function linToSrgb(v: number): number {
  if (v <= 0) return 0;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function hueToRgb(deg: number): Rgb {
  const h = (((deg % 360) + 360) % 360) / 60;
  const x = 1 - Math.abs((h % 2) - 1);
  if (h < 1) return [1, x, 0];
  if (h < 2) return [x, 1, 0];
  if (h < 3) return [0, 1, x];
  if (h < 4) return [0, x, 1];
  if (h < 5) return [x, 0, 1];
  return [1, 0, x];
}

/** RGB → HSL (h in degrees). */
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 1e-6) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return [h, s, l];
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s <= 1e-6) return [l, l, l];
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const [r1, g1, b1] = hueToRgb(h);
  // hueToRgb gives max=1,min=0 → scale to chroma and lift to lightness
  const m = l - c / 2;
  return [r1 * c + m, g1 * c + m, b1 * c + m];
}

/** S-shaped contrast curve that keeps 0→0, 0.5→0.5, 1→1. k>1 = more contrast. */
function contrastCurve(x: number, k: number): number {
  const v = clamp01(x);
  return v < 0.5 ? 0.5 * Math.pow(2 * v, k) : 1 - 0.5 * Math.pow(2 * (1 - v), k);
}

/* ------------------------------------------------------------------------ */
/* Curves (monotone cubic → 1024-entry table)                                */
/* ------------------------------------------------------------------------ */

const CURVE_RES = 1024;

export function sortCurve(points: CurvePoint[]): CurvePoint[] {
  const pts = (points?.length ? points : IDENTITY_CURVE)
    .map((p) => [clamp01(p[0]), clamp01(p[1])] as CurvePoint)
    .sort((a, b) => a[0] - b[0]);
  // Drop near-duplicate x (keeps the spline well defined)
  const out: CurvePoint[] = [];
  for (const p of pts) {
    if (out.length && Math.abs(out[out.length - 1][0] - p[0]) < 1e-3) {
      out[out.length - 1] = p;
    } else out.push(p);
  }
  if (out.length === 1) out.push([1, 1]);
  return out;
}

/** Fritsch–Carlson monotone cubic interpolation (no overshoot between points). */
export function evalCurve(points: CurvePoint[], x: number): number {
  const p = sortCurve(points);
  const n = p.length;
  if (x <= p[0][0]) return p[0][1];
  if (x >= p[n - 1][0]) return p[n - 1][1];
  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(p[i + 1][0] - p[i][0]);
    m.push((p[i + 1][1] - p[i][1]) / Math.max(1e-6, p[i + 1][0] - p[i][0]));
  }
  const t: number[] = new Array(n);
  t[0] = m[0];
  t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) {
    t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(m[i]) < 1e-9) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const a = t[i] / m[i];
    const b = t[i + 1] / m[i];
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      t[i] = k * a * m[i];
      t[i + 1] = k * b * m[i];
    }
  }
  let i = 0;
  while (i < n - 2 && x > p[i + 1][0]) i++;
  const h = dx[i];
  const u = (x - p[i][0]) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  return (
    (2 * u3 - 3 * u2 + 1) * p[i][1] +
    (u3 - 2 * u2 + u) * h * t[i] +
    (-2 * u3 + 3 * u2) * p[i + 1][1] +
    (u3 - u2) * h * t[i + 1]
  );
}

function curveTable(points: CurvePoint[]): Float32Array | null {
  if (curveIsIdentity(points)) return null;
  const tab = new Float32Array(CURVE_RES);
  for (let i = 0; i < CURVE_RES; i++) {
    tab[i] = clamp01(evalCurve(points, i / (CURVE_RES - 1)));
  }
  return tab;
}

function sampleTable(tab: Float32Array, x: number): number {
  const f = clamp01(x) * (CURVE_RES - 1);
  const i = Math.floor(f);
  const j = Math.min(CURVE_RES - 1, i + 1);
  return mix(tab[i], tab[j], f - i);
}

/* ------------------------------------------------------------------------ */
/* LUTs: built-in looks + .cube files                                        */
/* ------------------------------------------------------------------------ */

export interface CubeLut {
  size: number;
  /** RGB triples, red fastest */
  data: Float32Array;
  min: Rgb;
  max: Rgb;
  title?: string;
}

type LookFn = (c: Rgb) => Rgb;

function sat(c: Rgb, s: number): Rgb {
  const l = luma(c[0], c[1], c[2]);
  return [l + (c[0] - l) * s, l + (c[1] - l) * s, l + (c[2] - l) * s];
}
function gains(c: Rgb, g: Rgb): Rgb {
  return [c[0] * g[0], c[1] * g[1], c[2] * g[2]];
}
function curveAll(c: Rgb, k: number): Rgb {
  return [contrastCurve(c[0], k), contrastCurve(c[1], k), contrastCurve(c[2], k)];
}
function liftGain(c: Rgb, lift: number, gain: number): Rgb {
  return c.map((v) => lift + v * (gain - lift)) as Rgb;
}
function splitTone(c: Rgb, sh: Rgb, hi: Rgb): Rgb {
  const l = luma(c[0], c[1], c[2]);
  const ws = 1 - smoothstep(0, 0.55, l);
  const wh = smoothstep(0.45, 1, l);
  return [c[0] + sh[0] * ws + hi[0] * wh, c[1] + sh[1] * ws + hi[1] * wh, c[2] + sh[2] * ws + hi[2] * wh];
}

export const BUILTIN_LUTS: { id: string; label: string; fn: LookFn }[] = [
  {
    id: "teal_orange",
    label: "Teal & Orange",
    fn: (c) => sat(splitTone(curveAll(c, 1.22), [-0.04, 0.02, 0.06], [0.07, 0.02, -0.06]), 1.1),
  },
  {
    id: "film_warm",
    label: "Warm Film",
    fn: (c) => sat(gains(curveAll(liftGain(c, 0.04, 0.98), 1.15), [1.05, 1.0, 0.92]), 0.95),
  },
  {
    id: "cool_blue",
    label: "Cool Blue",
    fn: (c) => sat(gains(curveAll(c, 1.1), [0.93, 1.0, 1.09]), 0.9),
  },
  {
    id: "bleach_bypass",
    label: "Bleach Bypass",
    fn: (c) => curveAll(sat(c, 0.55), 1.35),
  },
  {
    id: "vintage_fade",
    label: "Vintage Fade",
    fn: (c) => sat(gains(liftGain(c, 0.08, 0.93), [1.04, 1.0, 0.88]), 0.8),
  },
  {
    id: "mono_contrast",
    label: "Mono Contrast",
    fn: (c) => {
      const l = contrastCurve(luma(c[0], c[1], c[2]), 1.4);
      return [l, l, l];
    },
  },
  {
    id: "golden_hour",
    label: "Golden Hour",
    fn: (c) => sat(splitTone(gains(c, [1.08, 1.0, 0.86]), [0.0, 0.0, 0.02], [0.05, 0.03, -0.04]), 1.1),
  },
  {
    id: "moody_green",
    label: "Moody Green",
    fn: (c) => sat(splitTone(curveAll(liftGain(c, 0.03, 1), 1.1), [-0.02, 0.03, 0.03], [0.01, 0.02, -0.02]), 0.85),
  },
  {
    id: "pastel",
    label: "Pastel",
    fn: (c) => sat(curveAll(liftGain(c, 0.06, 0.97), 0.85), 1.12),
  },
  {
    id: "night_blue",
    label: "Night Blue",
    fn: (c) => sat(gains(c, [0.82, 0.93, 1.12]), 0.8),
  },
  {
    id: "vivid",
    label: "Vivid",
    fn: (c) => sat(curveAll(c, 1.1), 1.35),
  },
  {
    id: "sepia_tone",
    label: "Sepia",
    fn: (c) => {
      const s: Rgb = [
        0.393 * c[0] + 0.769 * c[1] + 0.189 * c[2],
        0.349 * c[0] + 0.686 * c[1] + 0.168 * c[2],
        0.272 * c[0] + 0.534 * c[1] + 0.131 * c[2],
      ];
      return [mix(c[0], s[0], 0.85), mix(c[1], s[1], 0.85), mix(c[2], s[2], 0.85)];
    },
  },
];

const BUILTIN_BY_ID = new Map(BUILTIN_LUTS.map((l) => [l.id, l]));

/** Parse an Adobe/Resolve .cube 3D LUT. */
export function parseCube(text: string): CubeLut {
  let size = 0;
  let title: string | undefined;
  let min: Rgb = [0, 0, 0];
  let max: Rgb = [1, 1, 1];
  const values: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith("TITLE")) {
      title = line.replace(/^TITLE\s*/i, "").replace(/^"|"$/g, "");
      continue;
    }
    if (upper.startsWith("LUT_1D_SIZE")) {
      throw new Error("1D LUTs are not supported. Use a 3D .cube LUT.");
    }
    if (upper.startsWith("LUT_3D_SIZE")) {
      size = parseInt(line.split(/\s+/)[1], 10);
      continue;
    }
    if (upper.startsWith("DOMAIN_MIN")) {
      min = line.split(/\s+/).slice(1, 4).map(Number) as Rgb;
      continue;
    }
    if (upper.startsWith("DOMAIN_MAX")) {
      max = line.split(/\s+/).slice(1, 4).map(Number) as Rgb;
      continue;
    }
    if (/^[A-Z_]/.test(upper)) continue; // unknown keyword
    const parts = line.split(/\s+/);
    if (parts.length >= 3) {
      values.push(Number(parts[0]), Number(parts[1]), Number(parts[2]));
    }
  }
  if (!size || size < 2 || size > 256) throw new Error("Missing or invalid LUT_3D_SIZE.");
  if (values.length < size * size * size * 3) {
    throw new Error(`LUT data is incomplete (${values.length / 3} of ${size ** 3} entries).`);
  }
  if (values.some((v) => !Number.isFinite(v))) throw new Error("LUT contains invalid numbers.");
  return { size, data: new Float32Array(values.slice(0, size ** 3 * 3)), min, max, title };
}

function sampleCube(lut: CubeLut, c: Rgb): Rgb {
  const n = lut.size;
  const pos = [0, 1, 2].map((i) => {
    const t = clamp01((c[i] - lut.min[i]) / Math.max(1e-6, lut.max[i] - lut.min[i]));
    return t * (n - 1);
  });
  const i0 = pos.map((p) => Math.min(n - 2, Math.floor(p)));
  const f = pos.map((p, i) => p - i0[i]);
  const out: Rgb = [0, 0, 0];
  const d = lut.data;
  for (let dz = 0; dz <= 1; dz++) {
    const wz = dz ? f[2] : 1 - f[2];
    for (let dy = 0; dy <= 1; dy++) {
      const wy = dy ? f[1] : 1 - f[1];
      for (let dx = 0; dx <= 1; dx++) {
        const w = wz * wy * (dx ? f[0] : 1 - f[0]);
        if (w === 0) continue;
        const idx = ((i0[2] + dz) * n * n + (i0[1] + dy) * n + (i0[0] + dx)) * 3;
        out[0] += d[idx] * w;
        out[1] += d[idx + 1] * w;
        out[2] += d[idx + 2] * w;
      }
    }
  }
  return out;
}

/* Imported .cube files are cached by path (loaded with the fs plugin). */
const cubeCache = new Map<string, CubeLut>();
const cubeLoading = new Map<string, Promise<CubeLut>>();
const cubeErrors = new Map<string, string>();
let cubeVersion = 0;
const cubeListeners = new Set<() => void>();

export function onUserLutLoaded(fn: () => void): () => void {
  cubeListeners.add(fn);
  return () => cubeListeners.delete(fn);
}

export function userLutError(path: string): string | undefined {
  return cubeErrors.get(path);
}

export async function loadUserLut(path: string): Promise<CubeLut> {
  const hit = cubeCache.get(path);
  if (hit) return hit;
  const pending = cubeLoading.get(path);
  if (pending) return pending;
  const p = (async () => {
    try {
      const lut = parseCube(await readTextFile(path));
      cubeCache.set(path, lut);
      cubeErrors.delete(path);
      cubeVersion++;
      cubeListeners.forEach((fn) => fn());
      return lut;
    } catch (e) {
      cubeErrors.set(path, String(e instanceof Error ? e.message : e));
      throw e;
    } finally {
      cubeLoading.delete(path);
    }
  })();
  cubeLoading.set(path, p);
  return p;
}

/** Make sure every imported LUT used by these grades is in memory (export). */
export async function preloadUserLuts(grades: (Partial<ColorGrade> | undefined)[]) {
  const paths = new Set<string>();
  for (const g of grades) {
    if (g?.lut?.enabled && g.lut.id === "file" && g.lut.path) paths.add(g.lut.path);
  }
  await Promise.all([...paths].map((p) => loadUserLut(p).catch(() => undefined)));
}

/* ------------------------------------------------------------------------ */
/* The per-pixel pipeline                                                    */
/* ------------------------------------------------------------------------ */

interface Prepared {
  g: ColorGrade;
  auto: AutoParams | null;
  autoK: number;
  corr: Rgb | null;
  corrK: number;
  matchGain: Rgb | null;
  matchOffset: Rgb;
  matchK: number;
  look: LookFn | null;
  cube: CubeLut | null;
  lutK: number;
  protectSkin: boolean;
  adjust: boolean;
  wb: Rgb;
  expo: number;
  contrastK: number;
  tonal: boolean;
  satK: number;
  fade: number;
  wheels: boolean;
  lift: Rgb;
  gammaV: Rgb;
  gainV: Rgb;
  offsetV: Rgb;
  hsl: { center: number; left: number; right: number; h: number; s: number; l: number }[];
  wbExpo: boolean;
  invGamma: Rgb;
  curveM: Float32Array | null;
  curveR: Float32Array | null;
  curveG: Float32Array | null;
  curveB: Float32Array | null;
}

/** Zero-luma tint vector for a wheel puck. */
function wheelTint(w: WheelValue): Rgb {
  const rad = Math.min(1, Math.hypot(w.x, w.y));
  if (rad < 1e-4) return [0, 0, 0];
  // 0° = right, counter-clockwise (matches the wheel UI's hue layout)
  const deg = (Math.atan2(w.y, w.x) * 180) / Math.PI;
  const c = hueToRgb(deg);
  const l = luma(c[0], c[1], c[2]);
  return [(c[0] - l) * rad, (c[1] - l) * rad, (c[2] - l) * rad];
}

function prepare(g: ColorGrade): Prepared {
  const a = g.adjust;
  const t = a.temp / 100;
  const n = a.tint / 100;
  // White balance gains in linear light, normalised to keep luminance.
  let wb: Rgb = [1 + 0.22 * t + 0.05 * n, 1 - 0.18 * n, 1 - 0.22 * t + 0.05 * n];
  const wl = luma(wb[0], wb[1], wb[2]);
  wb = [wb[0] / wl, wb[1] / wl, wb[2] / wl];
  const c = a.contrast / 100;

  const wt = (id: WheelId) => wheelTint(g.wheels[id]);
  const lum = (id: WheelId) => g.wheels[id].lum / 100;
  const liftT = wt("lift");
  const gammaT = wt("gamma");
  const gainT = wt("gain");
  const offT = wt("offset");

  const lutOn = g.lut.enabled && g.lut.id !== "none" && g.lut.intensity > 0;
  const look = lutOn && g.lut.id !== "file" ? BUILTIN_BY_ID.get(g.lut.id)?.fn || null : null;
  const cube = lutOn && g.lut.id === "file" && g.lut.path ? cubeCache.get(g.lut.path) || null : null;
  if (lutOn && g.lut.id === "file" && g.lut.path && !cube) {
    void loadUserLut(g.lut.path).catch(() => undefined);
  }

  const hsl = g.hsl.enabled
    ? HSL_BANDS.map((b, i) => {
        const prev = HSL_BANDS[(i + HSL_BANDS.length - 1) % HSL_BANDS.length].hue;
        const next = HSL_BANDS[(i + 1) % HSL_BANDS.length].hue;
        return {
          center: b.hue,
          left: (b.hue - prev + 360) % 360,
          right: (next - b.hue + 360) % 360,
          ...g.hsl.bands[b.id],
        };
      }).filter(
        (b) => Math.abs(b.h) > 0.01 || Math.abs(b.s) > 0.01 || Math.abs(b.l) > 0.01,
      )
    : [];

  const cv = g.curves.enabled;
  return {
    g,
    auto: g.auto.enabled ? g.auto.params : null,
    autoK: g.auto.intensity / 100,
    corr: g.correction.enabled ? g.correction.gains : null,
    corrK: g.correction.intensity / 100,
    matchGain: g.match.enabled && g.match.offset ? g.match.gain : null,
    matchOffset: g.match.offset || [0, 0, 0],
    matchK: g.match.intensity / 100,
    look,
    cube,
    lutK: g.lut.intensity / 100,
    protectSkin: g.lut.protectSkin,
    adjust: g.adjust.enabled && POINT_ADJUST_KEYS.some((k) => Math.abs(a[k]) > 0.01),
    wb,
    expo: Math.pow(2, (a.exposure / 100) * 1.5),
    contrastK: c >= 0 ? 1 + c * 1.2 : 1 + c * 0.6,
    tonal:
      Math.abs(a.highlights) > 0.01 ||
      Math.abs(a.shadows) > 0.01 ||
      Math.abs(a.whites) > 0.01 ||
      Math.abs(a.blacks) > 0.01 ||
      Math.abs(a.brilliance) > 0.01,
    satK: 1 + a.saturation / 100 + (a.brilliance / 100) * 0.12,
    fade: a.fade / 100,
    wheels:
      g.wheels.enabled &&
      !(["lift", "gamma", "gain", "offset"] as WheelId[]).every((id) => wheelIsZero(g.wheels[id])),
    lift: [0, 1, 2].map((i) => liftT[i] * 0.2 + lum("lift") * 0.15) as Rgb,
    gammaV: [0, 1, 2].map((i) => gammaT[i] * 0.45 + lum("gamma") * 0.4) as Rgb,
    invGamma: [0, 1, 2].map((i) => 1 / Math.max(0.2, 1 + gammaT[i] * 0.45 + lum("gamma") * 0.4)) as Rgb,
    wbExpo: Math.abs(a.temp) > 0.01 || Math.abs(a.tint) > 0.01 || Math.abs(a.exposure) > 0.01,
    gainV: [0, 1, 2].map((i) => gainT[i] * 0.4 + lum("gain") * 0.4) as Rgb,
    offsetV: [0, 1, 2].map((i) => offT[i] * 0.12 + lum("offset") * 0.12) as Rgb,
    hsl,
    curveM: cv ? curveTable(g.curves.master) : null,
    curveR: cv ? curveTable(g.curves.red) : null,
    curveG: cv ? curveTable(g.curves.green) : null,
    curveB: cv ? curveTable(g.curves.blue) : null,
  };
}

/** Skin-tone weight 0…1 (orange hues, moderate saturation). */
function skinWeight(r: number, g: number, b: number): number {
  const [h, s, l] = rgbToHsl(r, g, b);
  const hd = Math.abs(((h - 25 + 540) % 360) - 180);
  return (
    (1 - smoothstep(12, 32, hd)) *
    smoothstep(0.08, 0.2, s) *
    (1 - smoothstep(0.75, 0.95, s)) *
    smoothstep(0.12, 0.25, l) *
    (1 - smoothstep(0.85, 0.97, l))
  );
}

function gradePixel(p: Prepared, input: Rgb): Rgb {
  let r = input[0];
  let g = input[1];
  let b = input[2];

  // 1) Auto adjust (levels + gamma from frame analysis)
  if (p.auto && p.autoK > 0) {
    const { black, white, gamma } = p.auto;
    const k = p.autoK;
    r = mix(r, Math.pow(clamp01((r - black[0]) / Math.max(0.05, white[0] - black[0])), gamma), k);
    g = mix(g, Math.pow(clamp01((g - black[1]) / Math.max(0.05, white[1] - black[1])), gamma), k);
    b = mix(b, Math.pow(clamp01((b - black[2]) / Math.max(0.05, white[2] - black[2])), gamma), k);
  }

  // 2) Colour correction (neutralise cast)
  if (p.corr && p.corrK > 0) {
    r *= mix(1, p.corr[0], p.corrK);
    g *= mix(1, p.corr[1], p.corrK);
    b *= mix(1, p.corr[2], p.corrK);
  }

  // 3) Colour match (per-channel mean / spread transfer)
  if (p.matchGain && p.matchK > 0) {
    const m = p.matchGain;
    const o = p.matchOffset;
    r = mix(r, r * m[0] + o[0], p.matchK);
    g = mix(g, g * m[1] + o[1], p.matchK);
    b = mix(b, b * m[2] + o[2], p.matchK);
  }

  // 4) LUT
  if ((p.look || p.cube) && p.lutK > 0) {
    const sr = clamp01(r);
    const sg = clamp01(g);
    const sb = clamp01(b);
    const out = p.cube ? sampleCube(p.cube, [sr, sg, sb]) : p.look!([sr, sg, sb]);
    let k = p.lutK;
    if (p.protectSkin) k *= 1 - 0.75 * skinWeight(sr, sg, sb);
    r = mix(r, out[0], k);
    g = mix(g, out[1], k);
    b = mix(b, out[2], k);
  }

  // 5) Basic adjust
  if (p.adjust) {
    // White balance + exposure in linear light
    if (p.wbExpo) {
      r = linToSrgb(srgbToLin(Math.max(0, r)) * p.wb[0] * p.expo);
      g = linToSrgb(srgbToLin(Math.max(0, g)) * p.wb[1] * p.expo);
      b = linToSrgb(srgbToLin(Math.max(0, b)) * p.wb[2] * p.expo);
    }
    // Contrast (S-curve around mid grey)
    if (Math.abs(p.contrastK - 1) > 1e-3) {
      r = contrastCurve(r, p.contrastK);
      g = contrastCurve(g, p.contrastK);
      b = contrastCurve(b, p.contrastK);
    }
    // Highlights / shadows / whites / blacks / brilliance (luminance based)
    if (p.tonal) {
      const a = p.g.adjust;
      const L = clamp01(luma(r, g, b));
      let dL = 0;
      dL += (a.highlights / 100) * 0.25 * smoothstep(0.45, 1.0, L);
      dL += (a.shadows / 100) * 0.25 * (1 - smoothstep(0.0, 0.55, L));
      dL += (a.whites / 100) * 0.2 * smoothstep(0.65, 1.0, L);
      dL += (a.blacks / 100) * 0.15 * (1 - smoothstep(0.0, 0.3, L));
      dL +=
        (a.brilliance / 100) *
        (0.16 * (1 - smoothstep(0.0, 0.6, L)) * smoothstep(0.0, 0.08, L) - 0.1 * smoothstep(0.6, 1.0, L));
      if (Math.abs(dL) > 1e-5) {
        if (L > 0.04) {
          const k = Math.max(0, L + dL) / L;
          r *= k;
          g *= k;
          b *= k;
        } else {
          r += dL;
          g += dL;
          b += dL;
        }
      }
    }
    // Saturation
    if (Math.abs(p.satK - 1) > 1e-3) {
      const L = luma(r, g, b);
      r = L + (r - L) * p.satK;
      g = L + (g - L) * p.satK;
      b = L + (b - L) * p.satK;
    }
    // Fade: lifted blacks, softer whites, a touch less colour
    if (p.fade > 1e-3) {
      const f = p.fade;
      const L = luma(r, g, b);
      const ds = 1 - 0.2 * f;
      const lift = 0.13 * f;
      const sc = 1 - 0.25 * f;
      r = lift + (L + (r - L) * ds) * sc;
      g = lift + (L + (g - L) * ds) * sc;
      b = lift + (L + (b - L) * ds) * sc;
    }
  }

  // 6) Colour wheels: gain → lift → gamma → offset
  if (p.wheels) {
    const w = (v: number, i: number) => {
      let x = v * (1 + p.gainV[i]);
      x = x + p.lift[i] * (1 - clamp01(x));
      x = Math.pow(Math.max(0, x), p.invGamma[i]);
      return x + p.offsetV[i];
    };
    r = w(r, 0);
    g = w(g, 1);
    b = w(b, 2);
  }

  // 7) HSL (eight hue bands)
  if (p.hsl.length) {
    const cr = clamp01(r);
    const cg = clamp01(g);
    const cb = clamp01(b);
    const max = Math.max(cr, cg, cb);
    const min = Math.min(cr, cg, cb);
    const d = max - min;
    if (d > 1e-6) {
      const l = (max + min) / 2;
      const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (s > 0.01) {
        let h: number;
        if (max === cr) h = ((cg - cb) / d + (cg < cb ? 6 : 0)) * 60;
        else if (max === cg) h = ((cb - cr) / d + 2) * 60;
        else h = ((cr - cg) / d + 4) * 60;
        let dh = 0;
        let ds = 0;
        let dl = 0;
        const satW = smoothstep(0.02, 0.22, s);
        for (const bd of p.hsl) {
          const dd = ((h - bd.center + 540) % 360) - 180;
          const tw = dd >= 0 ? (dd >= bd.right ? 0 : 1 - dd / bd.right) : -dd >= bd.left ? 0 : 1 + dd / bd.left;
          const wgt = tw * satW;
          if (wgt <= 0) continue;
          dh += wgt * bd.h;
          ds += wgt * bd.s;
          dl += wgt * bd.l;
        }
        if (dh || ds || dl) {
          const s2 = clamp01(s * (1 + ds / 100));
          const dlf = dl / 100;
          const l2 = clamp01(l + dlf * 0.5 * (dlf > 0 ? 1 - l : l));
          const o = hslToRgb(h + (dh / 100) * 30, s2, l2);
          r = o[0];
          g = o[1];
          b = o[2];
        }
      }
    }
  }

  // 8) Curves: master then per-channel
  if (p.curveM) {
    r = sampleTable(p.curveM, r);
    g = sampleTable(p.curveM, g);
    b = sampleTable(p.curveM, b);
  }
  if (p.curveR) r = sampleTable(p.curveR, r);
  if (p.curveG) g = sampleTable(p.curveG, g);
  if (p.curveB) b = sampleTable(p.curveB, b);

  return [clamp01(r), clamp01(g), clamp01(b)];
}

/* ------------------------------------------------------------------------ */
/* Baking                                                                    */
/* ------------------------------------------------------------------------ */

export const LUT_SIZE = 33;

/** Stable key for the point-operation part of a grade (thumbs excluded). */
const keyCache = new WeakMap<object, string>();
export function gradeLutKey(g: ColorGrade): string {
  let k = keyCache.get(g);
  if (!k) {
    // Spatial sliders (sharpen / clarity / particles / vignette) don't affect the LUT.
    const { sharpen: _s, clarity: _c, particles: _p, vignette: _v, ...pointAdjust } = g.adjust;
    void _s;
    void _c;
    void _p;
    void _v;
    k = JSON.stringify([g.auto, g.correction, { ...g.match, thumb: 0, label: 0 }, g.lut, pointAdjust, g.hsl, g.curves, g.wheels]);
    keyCache.set(g, k);
  }
  const lutReady = g.lut.id === "file" && g.lut.path ? (cubeCache.has(g.lut.path) ? cubeVersion : -1) : 0;
  return `${k}|${lutReady}`;
}

const bakeCache = new Map<string, Float32Array>();

/**
 * Bake the colour pipeline into an N³ RGB table (red fastest), or null when the
 * grade has no point operations (identity).
 */
export function bakeGradeLut(grade: ColorGrade, size = LUT_SIZE): Float32Array | null {
  if (!hasPointOps(grade)) return null;
  const key = `${size}|${gradeLutKey(grade)}`;
  const hit = bakeCache.get(key);
  if (hit) {
    bakeCache.delete(key);
    bakeCache.set(key, hit);
    return hit;
  }
  const p = prepare(grade);
  const out = new Float32Array(size * size * size * 3);
  const d = size - 1;
  let o = 0;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const c = gradePixel(p, [r / d, g / d, b / d]);
        out[o++] = c[0];
        out[o++] = c[1];
        out[o++] = c[2];
      }
    }
  }
  bakeCache.set(key, out);
  while (bakeCache.size > 24) {
    const first = bakeCache.keys().next().value;
    if (first === undefined) break;
    bakeCache.delete(first);
  }
  return out;
}

/** Apply the colour pipeline to one colour (used for UI swatches). */
export function gradeColor(grade: ColorGrade, c: Rgb): Rgb {
  return gradePixel(prepare(grade), c);
}

export function lutToCube(data: Float32Array, size: number, title = "NovaBlend grade"): string {
  const lines: string[] = [`TITLE "${title}"`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (let i = 0; i < data.length; i += 3) {
    lines.push(`${data[i].toFixed(5)} ${data[i + 1].toFixed(5)} ${data[i + 2].toFixed(5)}`);
  }
  return lines.join("\n") + "\n";
}

/* ------------------------------------------------------------------------ */
/* Spatial parameters (shared by shader + FFmpeg)                            */
/* ------------------------------------------------------------------------ */

export interface SpatialParams {
  /** unsharp amount, 5×5 luma box */
  sharpen: number;
  /** unsharp amount, 13×13 luma box */
  clarity: number;
  /** Noise amplitude on a 0…255 scale */
  grain: number;
  /** Signed vignette angle in radians (negative = white vignette) */
  vignette: number;
}

export function spatialParams(g: ColorGrade): SpatialParams {
  if (!g.adjust.enabled) return { sharpen: 0, clarity: 0, grain: 0, vignette: 0 };
  const a = g.adjust;
  return {
    sharpen: (clamp(a.sharpen, 0, 100) / 100) * 1.5,
    clarity: (clamp(a.clarity, 0, 100) / 100) * 0.8,
    grain: (clamp(a.particles, 0, 100) / 100) * 28,
    vignette: (clamp(a.vignette, -100, 100) / 100) * (Math.PI / 2) * 0.95,
  };
}

export const MASK_SHAPE_CODE: Record<GradeMaskShape, number> = {
  none: 0,
  linear: 1,
  mirror: 2,
  circle: 3,
  rectangle: 4,
};

/** Feather width in frame-height units. */
export function maskFeatherWidth(feather: number): number {
  return Math.max(0.0015, (clamp(feather, 0, 100) / 100) * 0.25);
}

const fmt = (n: number) => (Math.abs(n) < 1e-9 ? "0" : n.toFixed(6));

/**
 * FFmpeg `geq` alpha expression (0…255) for the grade mask. Mirrors the
 * maskWeight() function in the preview shader.
 */
export function gradeMaskExpr(m: ColorGrade["mask"]): string | null {
  if (m.shape === "none") return null;
  const th = (m.rotation * Math.PI) / 180;
  const cs = fmt(Math.cos(th));
  const sn = fmt(Math.sin(th));
  const fw = maskFeatherWidth(m.feather);
  const parts = [
    `st(0,(X/W-(${fmt(m.x)}))*W/H)`,
    `st(1,Y/H-(${fmt(m.y)}))`,
    `st(2,ld(0)*(${cs})+ld(1)*(${sn}))`,
    `st(3,-ld(0)*(${sn})+ld(1)*(${cs}))`,
    `st(6,${fmt(m.w)}*W/H*0.5)`,
    `st(7,${fmt(m.h)}*0.5)`,
  ];
  let d: string;
  switch (m.shape) {
    case "linear":
      d = "ld(3)";
      break;
    case "mirror":
      d = "abs(ld(3))-ld(7)";
      break;
    case "circle":
      d = "(hypot(ld(2)/ld(6),ld(3)/ld(7))-1)*min(ld(6),ld(7))";
      break;
    default:
      // Rounded-free box SDF
      parts.push("st(8,abs(ld(2))-ld(6))", "st(9,abs(ld(3))-ld(7))");
      d = "hypot(max(ld(8),0),max(ld(9),0))+min(max(ld(8),ld(9)),0)";
  }
  parts.push(`st(4,${d})`);
  parts.push(`st(5,clip((ld(4)+${fmt(fw)})/${fmt(2 * fw)},0,1))`);
  const m01 = "(1-ld(5)*ld(5)*(3-2*ld(5)))";
  parts.push(m.invert ? `255*(1-${m01})` : `255*${m01}`);
  return parts.join(";");
}

/** Everything the Rust exporter needs for one clip's grade. */
export function gradeExportParams(grade?: Partial<ColorGrade> | null) {
  const none = {
    gradeCube: null as string | null,
    gradeSharpen: 0,
    gradeClarity: 0,
    gradeGrain: 0,
    gradeVignette: 0,
    gradeMaskExpr: null as string | null,
  };
  if (!grade || !gradeIsActive(grade)) return none;
  const g = normalizeGradeCached(grade);
  const lut = bakeGradeLut(g);
  const sp = spatialParams(g);
  return {
    gradeCube: lut ? lutToCube(lut, LUT_SIZE) : null,
    gradeSharpen: sp.sharpen,
    gradeClarity: sp.clarity,
    gradeGrain: sp.grain,
    gradeVignette: sp.vignette,
    gradeMaskExpr: gradeMaskExpr(g.mask),
  };
}

/* ------------------------------------------------------------------------ */
/* Frame analysis: auto adjust, colour correction, colour match              */
/* ------------------------------------------------------------------------ */

export interface FrameStats {
  mean: Rgb;
  std: Rgb;
  /** Per-channel 0.5th / 99.5th percentiles */
  low: Rgb;
  high: Rgb;
  meanLuma: number;
}

export function analyzePixels(data: Uint8ClampedArray): FrameStats {
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const sum: Rgb = [0, 0, 0];
  const sum2: Rgb = [0, 0, 0];
  let lumaSum = 0;
  let n = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    hist[0][r]++;
    hist[1][g]++;
    hist[2][b]++;
    const rf = r / 255;
    const gf = g / 255;
    const bf = b / 255;
    sum[0] += rf;
    sum[1] += gf;
    sum[2] += bf;
    sum2[0] += rf * rf;
    sum2[1] += gf * gf;
    sum2[2] += bf * bf;
    lumaSum += luma(rf, gf, bf);
    n++;
  }
  n = Math.max(1, n);
  const pct = (h: Uint32Array, q: number) => {
    const target = q * n;
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += h[v];
      if (acc >= target) return v / 255;
    }
    return 1;
  };
  const mean = sum.map((s) => s / n) as Rgb;
  return {
    mean,
    std: sum2.map((s, i) => Math.sqrt(Math.max(0, s / n - mean[i] * mean[i]))) as Rgb,
    low: hist.map((h) => pct(h, 0.005)) as Rgb,
    high: hist.map((h) => pct(h, 0.995)) as Rgb,
    meanLuma: lumaSum / n,
  };
}

/** Levels stretch + midtone gamma that targets a balanced exposure. */
export function computeAutoParams(s: FrameStats): AutoParams {
  // Shared black / white points keep the colour balance intact.
  const black = Math.min(0.15, Math.min(s.low[0], s.low[1], s.low[2]));
  const white = Math.max(0.6, Math.max(s.high[0], s.high[1], s.high[2]));
  const normMean = clamp((s.meanLuma - black) / Math.max(0.05, white - black), 0.02, 0.98);
  const gamma = clamp(Math.log(0.46) / Math.log(normMean), 0.6, 1.6);
  return { black: [black, black, black], white: [white, white, white], gamma };
}

/** Grey-world white balance gains. */
export function computeCorrectionGains(s: FrameStats): Rgb {
  const avg = (s.mean[0] + s.mean[1] + s.mean[2]) / 3;
  return s.mean.map((m) => clamp(avg / Math.max(0.02, m), 0.75, 1.33)) as Rgb;
}

/** Per-channel mean/spread transfer from the source frame to the reference. */
export function computeMatch(src: FrameStats, ref: FrameStats): { gain: Rgb; offset: Rgb } {
  const gain = [0, 1, 2].map((i) => clamp(ref.std[i] / Math.max(0.01, src.std[i]), 0.5, 2)) as Rgb;
  const offset = [0, 1, 2].map((i) => clamp(ref.mean[i] - gain[i] * src.mean[i], -0.5, 0.5)) as Rgb;
  return { gain, offset };
}

/** Draw a video / image into a small canvas and return pixels + a thumbnail. */
export function sampleImageSource(
  src: CanvasImageSource,
  srcW: number,
  srcH: number,
  maxW = 160,
): { stats: FrameStats; thumb: string } {
  const w = Math.max(8, Math.min(maxW, srcW));
  const h = Math.max(8, Math.round((w * srcH) / Math.max(1, srcW)));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas 2D is not available");
  ctx.drawImage(src, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  return { stats: analyzePixels(data), thumb: canvas.toDataURL("image/jpeg", 0.72) };
}

/** Read an image file from disk and sample it (no network, no CSP issues). */
export async function sampleImageFile(path: string) {
  const bytes = await readFile(path);
  const ext = path.toLowerCase().split(".").pop() || "";
  const type = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : ext === "bmp" ? "image/bmp" : "image/jpeg";
  const bitmap = await createImageBitmap(new Blob([bytes], { type }));
  try {
    return sampleImageSource(bitmap, bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
}

/* ------------------------------------------------------------------------ */
/* User presets (kept per machine)                                           */
/* ------------------------------------------------------------------------ */

export interface GradePreset {
  id: string;
  name: string;
  grade: ColorGrade;
}

const PRESET_KEY = "novablend.gradePresets.v1";

export function loadGradePresets(): GradePreset[] {
  try {
    const raw = localStorage.getItem(PRESET_KEY);
    const list = raw ? (JSON.parse(raw) as GradePreset[]) : [];
    return Array.isArray(list) ? list.map((p) => ({ ...p, grade: normalizeGrade(p.grade) })) : [];
  } catch {
    return [];
  }
}

export function saveGradePresets(list: GradePreset[]) {
  try {
    localStorage.setItem(PRESET_KEY, JSON.stringify(list));
  } catch {
    /* storage unavailable */
  }
}

/** Hue (deg) → CSS colour for UI gradients. */
export function hueCss(deg: number, s = 85, l = 55) {
  return `hsl(${Math.round(((deg % 360) + 360) % 360)} ${s}% ${l}%)`;
}
