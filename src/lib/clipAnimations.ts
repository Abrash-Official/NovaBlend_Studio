/**
 * Clip animations (CapCut-style In / Out / Combo).
 *
 * Every preset is written ONCE as small formulas in FFmpeg expression syntax,
 * in terms of `p` (0→1 progress through the animation). The same formula is:
 *  - parsed + evaluated here for the live preview (CSS transform per frame), and
 *  - printed back as an FFmpeg expression for export (perspective/geq filters),
 * so preview and export move identically.
 *
 * Properties (all optional, identity when missing):
 *  x, y   offset as a fraction of the canvas width / height
 *  s      uniform scale multiplier; sx, sy extra per-axis scale
 *  r      rotation in degrees (clockwise)
 *  a      opacity multiplier 0…1
 *  b      brightness multiplier (1 = unchanged)
 *
 * In presets go from their start state (p=0) to identity (p=1). Out presets
 * reuse the In formula played backwards. Combo formulas loop seamlessly
 * (value at p=0 equals p=1) and repeat over the whole clip.
 */

import type { ClipEffects } from "../types/editor";

export type AnimKind = "in" | "out" | "combo";
export type AnimCategory = "trending" | "basic" | "dynamic" | "light" | "glitch";

export interface ClipAnim {
  id: string;
  /** In / Out: length in seconds. Combo: seconds per loop. */
  duration: number;
  /** Strength 0…2 (1 = as designed): scales how far the motion goes. */
  intensity?: number;
}

export const ANIM_INTENSITY_RANGE = { min: 0.1, max: 2 } as const;
function animK(a: ClipAnim | null | undefined) {
  const k = a?.intensity ?? 1;
  return Number.isFinite(k) ? Math.max(ANIM_INTENSITY_RANGE.min, Math.min(ANIM_INTENSITY_RANGE.max, k)) : 1;
}

type Prop = "x" | "y" | "s" | "sx" | "sy" | "r" | "a" | "b";
type Formula = Partial<Record<Prop, string>>;

export interface AnimPreset {
  id: string;
  label: string;
  kind: AnimKind;
  categories: AnimCategory[];
  f: Formula;
}

// ---------------------------------------------------------------- formulas

/** Shared easing snippets (FFmpeg syntax, variable p). */
const E = "(1-pow(1-p,3))"; // ease-out cubic
const BACK = "(1+2.7*pow(p-1,3)+1.7*pow(p-1,2))"; // ease-out back (overshoot)
const ALPHA_FAST = "min(1,p*3)";

/** In-motions; each Out preset plays one of these backwards. */
const MOTIONS: Record<string, Formula> = {
  fade: { a: E },
  zoom_in: { s: `(0.3+0.7*${E})`, a: ALPHA_FAST },
  zoom_out: { s: `(1.6-0.6*${E})`, a: ALPHA_FAST },
  slide_left: { x: `(1-${E})` },
  slide_right: { x: `(${E}-1)` },
  slide_up: { y: `(1-${E})` },
  slide_down: { y: `(${E}-1)` },
  rotate: { r: `(-180*(1-${E}))`, s: `(0.4+0.6*${E})`, a: ALPHA_FAST },
  spin_zoom: { r: `(-720*(1-${E}))`, s: `max(0.02,${E})` },
  pop: { s: `max(0.02,${BACK})`, a: "min(1,p*4)" },
  bounce: { y: "(-0.5*(1-p)*exp(-3*p)*abs(cos(10*p)))", a: "min(1,p*5)" },
  swing: { r: "(30*(1-p)*cos(12*p))", a: "min(1,p*4)" },
  shake: {
    x: "(0.05*(1-p)*sin(70*p))",
    y: "(0.035*(1-p)*cos(53*p))",
    a: "min(1,p*5)",
  },
  flip: { sx: `max(0.02,${E})` },
  flip_v: { sy: `max(0.02,${E})` },
  rise: { y: `(0.25*(1-${E}))`, s: `(0.9+0.1*${E})`, a: E },
  drop: { y: `(-0.25*(1-${E}))`, s: `(1.1-0.1*${E})`, a: E },
  tilt: { r: `(-25*(1-${E}))`, x: `(-0.3*(1-${E}))`, a: E },
  flash: { b: "(1+2.2*pow(1-p,2))", a: "min(1,p*5)" },
  light_fade: { b: `(1+1.4*(1-${E}))`, a: E },
  dark_fade: { b: `max(0,${E})`, a: "min(1,p*2)" },
  glitch: {
    x: "(0.06*(1-p)*sin(91*p)*sin(17*p))",
    b: "(1+0.7*(1-p)*gt(sin(53*p),0.55))",
    a: "min(1,p*6)",
  },
  glitch_zoom: {
    s: "(1+0.25*(1-p)*gt(sin(41*p),0.2))",
    x: "(0.04*(1-p)*sin(77*p))",
    a: "min(1,p*6)",
  },
  shutter: { sy: `max(0.02,${BACK})`, b: "(1+1*(1-p))" },
};

type MotionDef = {
  motion: keyof typeof MOTIONS;
  inLabel: string;
  outLabel: string;
  cats: AnimCategory[];
};

const MOTION_LIST: MotionDef[] = [
  { motion: "fade", inLabel: "Fade In", outLabel: "Fade Out", cats: ["trending", "basic"] },
  { motion: "zoom_in", inLabel: "Zoom In", outLabel: "Zoom Away", cats: ["trending", "basic"] },
  { motion: "zoom_out", inLabel: "Zoom Out", outLabel: "Zoom Close", cats: ["trending", "basic"] },
  { motion: "slide_left", inLabel: "Slide Left", outLabel: "Exit Right", cats: ["basic"] },
  { motion: "slide_right", inLabel: "Slide Right", outLabel: "Exit Left", cats: ["basic"] },
  { motion: "slide_up", inLabel: "Slide Up", outLabel: "Exit Down", cats: ["basic"] },
  { motion: "slide_down", inLabel: "Slide Down", outLabel: "Exit Up", cats: ["basic"] },
  { motion: "rotate", inLabel: "Rotate In", outLabel: "Rotate Out", cats: ["basic", "dynamic"] },
  { motion: "spin_zoom", inLabel: "Spin Zoom", outLabel: "Spin Away", cats: ["trending", "dynamic"] },
  { motion: "pop", inLabel: "Pop", outLabel: "Pop Out", cats: ["trending", "dynamic"] },
  { motion: "bounce", inLabel: "Bounce", outLabel: "Bounce Out", cats: ["dynamic"] },
  { motion: "swing", inLabel: "Swing", outLabel: "Swing Out", cats: ["dynamic"] },
  { motion: "shake", inLabel: "Shake", outLabel: "Shake Out", cats: ["trending", "dynamic"] },
  { motion: "flip", inLabel: "Flip", outLabel: "Flip Out", cats: ["dynamic"] },
  { motion: "flip_v", inLabel: "Flip Vertical", outLabel: "Flip Up", cats: ["dynamic"] },
  { motion: "rise", inLabel: "Rise", outLabel: "Sink", cats: ["basic"] },
  { motion: "drop", inLabel: "Drop", outLabel: "Lift", cats: ["basic"] },
  { motion: "tilt", inLabel: "Tilt In", outLabel: "Tilt Out", cats: ["dynamic"] },
  { motion: "flash", inLabel: "Flash", outLabel: "Flash Out", cats: ["trending", "light"] },
  { motion: "light_fade", inLabel: "Light Fade", outLabel: "Fade to White", cats: ["light"] },
  { motion: "dark_fade", inLabel: "From Black", outLabel: "To Black", cats: ["light"] },
  { motion: "shutter", inLabel: "Shutter", outLabel: "Shutter Close", cats: ["light"] },
  { motion: "glitch", inLabel: "Glitch", outLabel: "Glitch Out", cats: ["trending", "glitch"] },
  { motion: "glitch_zoom", inLabel: "Glitch Zoom", outLabel: "Glitch Zoom Out", cats: ["glitch"] },
];

const TAU = "(2*PI*p)";
const COMBOS: { id: string; label: string; cats: AnimCategory[]; f: Formula }[] = [
  { id: "pulse", label: "Pulse", cats: ["trending", "basic"], f: { s: `(1+0.04*(1-cos${TAU}))` } },
  { id: "zoom_in_out", label: "Zoom In & Out", cats: ["trending", "basic"], f: { s: `(1+0.09*(1-cos${TAU}))` } },
  { id: "swing_loop", label: "Pendulum", cats: ["trending", "dynamic"], f: { r: `(7*sin${TAU})` } },
  { id: "rock", label: "Rock Vertically", cats: ["dynamic"], f: { y: `(0.025*sin${TAU})`, r: `(2.5*sin(2*PI*p+1))` } },
  { id: "float", label: "Float", cats: ["basic"], f: { y: `(0.03*sin${TAU})` } },
  { id: "sway", label: "Sway", cats: ["basic"], f: { x: `(0.03*sin${TAU})` } },
  { id: "wobble", label: "Wobble", cats: ["dynamic"], f: { r: `(4*sin${TAU})`, x: "(0.015*sin(4*PI*p))" } },
  { id: "shake_loop", label: "Shake", cats: ["trending", "glitch"], f: { x: "(0.012*sin(14*PI*p))", y: "(0.01*cos(10*PI*p))" } },
  {
    id: "heartbeat",
    label: "Heartbeat",
    cats: ["trending", "dynamic"],
    f: { s: "(1+0.08*exp(-pow((p-0.2)*12,2))+0.05*exp(-pow((p-0.45)*12,2)))" },
  },
  { id: "spin_loop", label: "Spin", cats: ["dynamic"], f: { r: "(360*p)" } },
  { id: "flicker", label: "Flicker", cats: ["light"], f: { b: "(1+0.45*gt(sin(6*PI*p),0.75))" } },
  { id: "breathe_light", label: "Breathe Light", cats: ["light"], f: { b: `(1+0.18*(1-cos${TAU})/2)` } },
  {
    id: "glitch_loop",
    label: "Glitch",
    cats: ["glitch"],
    f: { x: "(0.02*gt(sin(22*PI*p),0.8)*sin(90*p))", b: "(1+0.4*gt(sin(14*PI*p),0.85))" },
  },
  { id: "jelly", label: "Jelly", cats: ["dynamic"], f: { sx: `(1+0.05*sin${TAU})`, sy: `(1-0.05*sin${TAU})` } },
];

export const ANIM_PRESETS: AnimPreset[] = [
  ...MOTION_LIST.map((m) => ({
    id: `in_${m.motion}`,
    label: m.inLabel,
    kind: "in" as const,
    categories: m.cats,
    f: MOTIONS[m.motion],
  })),
  ...MOTION_LIST.map((m) => ({
    id: `out_${m.motion}`,
    label: m.outLabel,
    kind: "out" as const,
    categories: m.cats,
    f: MOTIONS[m.motion],
  })),
  ...COMBOS.map((c) => ({
    id: `combo_${c.id}`,
    label: c.label,
    kind: "combo" as const,
    categories: c.cats,
    f: c.f,
  })),
];

export const ANIM_CATEGORIES: { id: AnimCategory; label: string }[] = [
  { id: "trending", label: "Trending" },
  { id: "basic", label: "Basic" },
  { id: "dynamic", label: "Dynamic" },
  { id: "light", label: "Light" },
  { id: "glitch", label: "Glitch" },
];

export const ANIM_DEFAULT_DURATION: Record<AnimKind, number> = {
  in: 0.5,
  out: 0.5,
  combo: 1.2,
};

const PRESET_BY_ID = new Map(ANIM_PRESETS.map((p) => [p.id, p]));
export function animPreset(id: string | undefined) {
  return id ? PRESET_BY_ID.get(id) : undefined;
}

// ------------------------------------------------- tiny expression engine

type Node =
  | { t: "num"; v: number }
  | { t: "var"; name: string }
  | { t: "neg"; a: Node }
  | { t: "bin"; op: "+" | "-" | "*" | "/"; a: Node; b: Node }
  | { t: "call"; fn: string; args: Node[] };

const FUNCS: Record<string, (...a: number[]) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  exp: Math.exp,
  pow: Math.pow,
  abs: Math.abs,
  sqrt: Math.sqrt,
  floor: Math.floor,
  min: Math.min,
  max: Math.max,
  gt: (a, b) => (a > b ? 1 : 0),
  lt: (a, b) => (a < b ? 1 : 0),
  if: (c, a, b = 0) => (c !== 0 ? a : b),
  clip: (x, lo, hi) => Math.min(hi, Math.max(lo, x)),
  mod: (a, b) => a - Math.floor(a / b) * b,
};

function parse(src: string): Node {
  const toks = src.match(/\d+\.?\d*|\.\d+|[A-Za-z_]\w*|[-+*/(),]/g) || [];
  let i = 0;
  const peek = () => toks[i];
  const take = (want?: string) => {
    const tok = toks[i++];
    if (want && tok !== want) throw new Error(`anim expr: expected ${want} in ${src}`);
    return tok;
  };
  const primary = (): Node => {
    const tok = take();
    if (tok === "(") {
      const n = expr();
      take(")");
      return n;
    }
    if (tok === "-") return { t: "neg", a: primary() };
    if (/^[\d.]/.test(tok)) return { t: "num", v: parseFloat(tok) };
    if (tok === "PI") return { t: "num", v: Math.PI };
    if (/^[A-Za-z_]/.test(tok)) {
      if (peek() === "(") {
        if (!FUNCS[tok]) throw new Error(`anim expr: unknown function ${tok}`);
        take("(");
        const args: Node[] = [expr()];
        while (peek() === ",") {
          take(",");
          args.push(expr());
        }
        take(")");
        return { t: "call", fn: tok, args };
      }
      return { t: "var", name: tok };
    }
    throw new Error(`anim expr: unexpected ${tok} in ${src}`);
  };
  const term = (): Node => {
    let n = primary();
    while (peek() === "*" || peek() === "/") {
      const op = take() as "*" | "/";
      n = { t: "bin", op, a: n, b: primary() };
    }
    return n;
  };
  const expr = (): Node => {
    let n = term();
    while (peek() === "+" || peek() === "-") {
      const op = take() as "+" | "-";
      n = { t: "bin", op, a: n, b: term() };
    }
    return n;
  };
  const root = expr();
  if (i !== toks.length) throw new Error(`anim expr: trailing input in ${src}`);
  return root;
}

type Fn = (p: number) => number;
function compile(n: Node): Fn {
  switch (n.t) {
    case "num": {
      const v = n.v;
      return () => v;
    }
    case "var":
      return (p) => p;
    case "neg": {
      const a = compile(n.a);
      return (p) => -a(p);
    }
    case "bin": {
      const a = compile(n.a);
      const b = compile(n.b);
      switch (n.op) {
        case "+":
          return (p) => a(p) + b(p);
        case "-":
          return (p) => a(p) - b(p);
        case "*":
          return (p) => a(p) * b(p);
        default:
          return (p) => a(p) / b(p);
      }
    }
    case "call": {
      const f = FUNCS[n.fn];
      const args = n.args.map(compile);
      return (p) => f(...args.map((g) => g(p)));
    }
  }
}

/** Print as FFmpeg expression, with variable `p` replaced by `pExpr`. */
function print(n: Node, pExpr: string): string {
  switch (n.t) {
    case "num":
      return Number.isInteger(n.v) ? String(n.v) : n.v.toFixed(6).replace(/0+$/, "");
    case "var":
      return `(${pExpr})`;
    case "neg":
      return `(-${print(n.a, pExpr)})`;
    case "bin":
      return `(${print(n.a, pExpr)}${n.op}${print(n.b, pExpr)})`;
    case "call":
      return `${n.fn}(${n.args.map((a) => print(a, pExpr)).join(",")})`;
  }
}

const astCache = new Map<string, { ast: Node; fn: Fn }>();
function compiled(src: string) {
  let hit = astCache.get(src);
  if (!hit) {
    const ast = parse(src);
    hit = { ast, fn: compile(ast) };
    astCache.set(src, hit);
  }
  return hit;
}

// ------------------------------------------------------------ evaluation

export interface AnimState {
  x: number;
  y: number;
  sx: number;
  sy: number;
  r: number;
  a: number;
  b: number;
}

export const ANIM_IDENTITY: AnimState = { x: 0, y: 0, sx: 1, sy: 1, r: 0, a: 1, b: 1 };

/** Scale a property's deviation from identity by `k` (intensity). */
function kScale(prop: Prop, v: number, k: number) {
  if (k === 1) return v;
  if (prop === "x" || prop === "y" || prop === "r") return v * k;
  if (prop === "a") return 1 - (1 - v) * k;
  return 1 + (v - 1) * k; // s, sx, sy, b
}

function applyFormula(st: AnimState, f: Formula, p: number, k = 1) {
  const v = (prop: Prop, d: number) =>
    f[prop] ? kScale(prop, compiled(f[prop]!).fn(p), k) : d;
  st.x += v("x", 0);
  st.y += v("y", 0);
  const s = v("s", 1);
  st.sx *= s * v("sx", 1);
  st.sy *= s * v("sy", 1);
  st.r += v("r", 0);
  st.a *= Math.max(0, Math.min(1, v("a", 1)));
  st.b *= Math.max(0, v("b", 1));
}

type AnimFx = Pick<ClipEffects, "animIn" | "animOut" | "animCombo">;

/** In / Out lengths clamped so they fit the clip together. */
export function animWindows(fx: AnimFx, clipDur: number) {
  const L = Math.max(0.05, clipDur);
  let dIn = animPreset(fx.animIn?.id)?.kind === "in" ? Math.max(0.05, fx.animIn!.duration) : 0;
  let dOut = animPreset(fx.animOut?.id)?.kind === "out" ? Math.max(0.05, fx.animOut!.duration) : 0;
  if (dIn + dOut > L) {
    const k = L / (dIn + dOut);
    dIn *= k;
    dOut *= k;
  }
  const combo = animPreset(fx.animCombo?.id)?.kind === "combo" ? fx.animCombo! : null;
  return { L, dIn, dOut, combo };
}

export function hasClipAnim(fx: Partial<AnimFx> | undefined) {
  return !!(fx && (fx.animIn?.id || fx.animOut?.id || fx.animCombo?.id));
}

/** Animation state at clip-local time `t` (seconds from the clip's start). */
export function clipAnimAt(fx: AnimFx, t: number, clipDur: number): AnimState | null {
  if (!hasClipAnim(fx)) return null;
  const { L, dIn, dOut, combo } = animWindows(fx, clipDur);
  const st = { ...ANIM_IDENTITY };
  if (dIn > 0 && t < dIn)
    applyFormula(st, animPreset(fx.animIn!.id)!.f, Math.max(0, t / dIn), animK(fx.animIn));
  if (dOut > 0 && t > L - dOut)
    applyFormula(st, animPreset(fx.animOut!.id)!.f, Math.max(0, (L - t) / dOut), animK(fx.animOut));
  if (combo) {
    const P = Math.max(0.1, combo.duration);
    const ph = (((t % P) + P) % P) / P;
    applyFormula(st, animPreset(combo.id)!.f, ph, animK(combo));
  }
  return st;
}

/** Preview a single preset at progress p (0…1) — used by the library cards. */
export function presetStateAt(preset: AnimPreset, p: number, intensity = 1): AnimState {
  const st = { ...ANIM_IDENTITY };
  applyFormula(st, preset.f, preset.kind === "out" ? 1 - p : p, intensity);
  return st;
}

/** CSS for the animated part of a layer (put before the clip's own transform). */
export function animCssTransform(st: AnimState) {
  return `rotate(${st.r.toFixed(3)}deg) scale(${st.sx.toFixed(4)}, ${st.sy.toFixed(4)})`;
}

// ---------------------------------------------------------------- export

export interface AnimExport {
  /** FFmpeg expressions in clip-local seconds `T` (identity props omitted). */
  x?: string;
  y?: string;
  sx?: string;
  sy?: string;
  r?: string;
  a?: string;
  b?: string;
  /** Clip-local [start, end] seconds where anything moves. */
  ranges: [number, number][];
}

export function clipAnimExport(fx: AnimFx, clipDur: number): AnimExport | null {
  if (!hasClipAnim(fx)) return null;
  const { L, dIn, dOut, combo } = animWindows(fx, clipDur);
  const parts: { f: Formula; p: string; gate: string; k: number }[] = [];
  const ranges: [number, number][] = [];
  const n = (v: number) => v.toFixed(4);
  if (dIn > 0) {
    parts.push({ f: animPreset(fx.animIn!.id)!.f, p: `clip(T/${n(dIn)},0,1)`, gate: `lt(T,${n(dIn)})`, k: animK(fx.animIn) });
    ranges.push([0, dIn]);
  }
  if (dOut > 0) {
    parts.push({
      f: animPreset(fx.animOut!.id)!.f,
      p: `clip((${n(L)}-T)/${n(dOut)},0,1)`,
      gate: `gt(T,${n(L - dOut)})`,
      k: animK(fx.animOut),
    });
    ranges.push([L - dOut, L]);
  }
  if (combo) {
    const P = Math.max(0.1, combo.duration);
    parts.push({ f: animPreset(combo.id)!.f, p: `mod(T,${n(P)})/${n(P)}`, gate: "1", k: animK(combo) });
    ranges.splice(0, ranges.length, [0, L]);
  }
  const out: AnimExport = { ranges };
  const join = (prop: Prop, identity: number, op: "+" | "*", clampAlpha = false) => {
    const terms: string[] = [];
    for (const part of parts) {
      const src = part.f[prop];
      if (!src) continue;
      let e = print(compiled(src).ast, part.p);
      // Same intensity scaling as kScale() in the preview.
      if (part.k !== 1) {
        const k = part.k.toFixed(4);
        if (prop === "x" || prop === "y" || prop === "r") e = `(${e})*${k}`;
        else if (prop === "a") e = `(1-(1-(${e}))*${k})`;
        else e = `(1+((${e})-1)*${k})`;
      }
      if (clampAlpha) e = `clip(${e},0,1)`;
      // Outside its window a part contributes identity (same as the preview).
      terms.push(part.gate === "1" ? e : `if(${part.gate},${e},${identity})`);
    }
    return terms.length ? terms.join(op) : undefined;
  };
  const scale = (axis: "sx" | "sy") => {
    const s = join("s", 1, "*");
    const own = join(axis, 1, "*");
    return s && own ? `(${s})*(${own})` : s || own;
  };
  out.x = join("x", 0, "+");
  out.y = join("y", 0, "+");
  out.sx = scale("sx");
  out.sy = scale("sy");
  out.r = join("r", 0, "+");
  out.a = join("a", 1, "*", true);
  out.b = join("b", 1, "*");
  return out;
}
