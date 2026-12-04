import { useEditorStore } from "../store/editorStore";

/**
 * Slider "magnet": while dragging, a value close to the default snaps onto it,
 * so editors can find the neutral point (0, 100 %, 1×…) without hunting.
 * Only pointer drags snap; typed values and arrow keys stay exact.
 */

/** Fraction of the slider range that pulls the thumb onto the default. */
const SNAP_FRACTION = 0.03;

export function snapToDefault(v: number, def: number | undefined, min: number, max: number): number {
  if (!useEditorStore.getState().magnetEnabled) return v; // global magnet button
  if (def === undefined || !Number.isFinite(def) || def < min || def > max) return v;
  return Math.abs(v - def) <= (max - min) * SNAP_FRACTION ? def : v;
}

/** Defaults for NumberSlider rows that don't pass one explicitly (by label). */
const LABEL_DEFAULTS: Record<string, number> = {
  Volume: 1,
  "Playback Speed": 1,
  Scale: 1,
  Opacity: 1,
  Contrast: 1,
  Saturation: 1,
  "Pos X": 0,
  "Pos Y": 0,
  Rotation: 0,
  Brightness: 0,
  Temperature: 0,
  Tint: 0,
  Sharpness: 0,
  Vignette: 0,
  "Fade In": 0,
  "Fade Out": 0,
  "Crop X": 0,
  "Crop Y": 0,
  "Crop W": 1,
  "Crop H": 1,
  // Text (see DEFAULT_TEXT)
  Size: 72,
  "Letter spacing": 0,
  "Line height": 1.25,
  "Outline width": 0,
  Blur: 10,
  "Offset X": 2,
  "Offset Y": 3,
  "Box opacity": 0,
  "Position X": 0.5,
  "Position Y": 0.5,
};

export function defaultForLabel(label: string, min: number, max: number): number | undefined {
  if (label in LABEL_DEFAULTS) return LABEL_DEFAULTS[label];
  return min < 0 && max > 0 ? 0 : undefined;
}

/**
 * CSS `left` for a mark at value `def` on a native range input, matching the
 * thumb centre (which travels from thumb/2 to width - thumb/2).
 */
export function detentLeft(def: number, min: number, max: number, thumbPx: number): string {
  const f = (def - min) / Math.max(1e-9, max - min);
  return `calc(${thumbPx / 2}px + (100% - ${thumbPx}px) * ${f.toFixed(5)})`;
}
