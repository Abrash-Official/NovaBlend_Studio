import { CSSProperties, useEffect, useRef, useState } from "react";
import { detentLeft, snapToDefault } from "../../lib/sliderSnap";
import { ChevronDown, ChevronUp } from "lucide-react";

type Props = {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** Value restored on double-click of the label / track */
  defaultValue?: number;
  /** CSS background for the track (e.g. a gradient) */
  track?: string;
  disabled?: boolean;
  suffix?: string;
  /** Called once when a drag / edit starts (undo snapshot). */
  onBegin?: () => void;
  onChange: (v: number) => void;
};

const clamp = (n: number, a: number, b: number) => Math.min(b, Math.max(a, n));

/** CapCut-style row: label, slider with an optional colour track, number box with steppers. */
export function GradeSlider({
  label,
  value,
  min,
  max,
  step = 1,
  defaultValue = 0,
  track,
  disabled,
  suffix,
  onBegin,
  onChange,
}: Props) {
  const draggingRef = useRef(false);
  const decimals = step < 1 ? Math.min(2, (String(step).split(".")[1] || "").length) : 0;
  const shown = value.toFixed(decimals);
  const [draft, setDraft] = useState(shown);
  useEffect(() => setDraft(shown), [shown]);

  const commit = (raw: string) => {
    const n = Number(raw.replace(/[^\d.\-]/g, ""));
    if (!Number.isFinite(n)) {
      setDraft(shown);
      return;
    }
    const v = clamp(Number(n.toFixed(decimals)), min, max);
    if (v !== value) {
      onBegin?.();
      onChange(v);
    } else setDraft(shown);
  };
  const nudge = (dir: 1 | -1) => {
    onBegin?.();
    onChange(clamp(Number((value + dir * step).toFixed(decimals)), min, max));
  };
  const reset = () => {
    if (value === defaultValue) return;
    onBegin?.();
    onChange(defaultValue);
  };

  const pct = ((value - min) / Math.max(1e-9, max - min)) * 100;
  const zeroPct = ((clamp(defaultValue, min, max) - min) / Math.max(1e-9, max - min)) * 100;

  return (
    <div className={`gslider${disabled ? " disabled" : ""}`}>
      <div className="gslider-head">
        <span className="gslider-label" onDoubleClick={reset} title="Double-click to reset">
          {label}
        </span>
      </div>
      <div className="gslider-row">
        <div
          className={`gslider-track-wrap${track ? " colored" : ""}${value === defaultValue && defaultValue > min && defaultValue < max ? " slider-snapped" : ""}`}
          style={
            {
              "--gs-track": track || "var(--bg-3)",
              "--gs-fill": `${pct}%`,
              "--gs-zero": `${zeroPct}%`,
            } as CSSProperties
          }
        >
          {defaultValue > min && defaultValue < max && (
            <span
              className={`slider-detent${value === defaultValue ? " on" : ""}`}
              style={{ left: detentLeft(defaultValue, min, max, 12) }}
              aria-hidden
            />
          )}
          <input
            type="range"
            className="gslider-range"
            min={min}
            max={max}
            step={step}
            value={value}
            disabled={disabled}
            onPointerDown={() => {
              draggingRef.current = true;
              onBegin?.();
            }}
            onPointerUp={() => (draggingRef.current = false)}
            onPointerCancel={() => (draggingRef.current = false)}
            onKeyDown={(e) => {
              if (e.key.startsWith("Arrow") || e.key === "Home" || e.key === "End") onBegin?.();
            }}
            onDoubleClick={reset}
            onChange={(e) => {
              const raw = Number(e.target.value);
              onChange(draggingRef.current ? snapToDefault(raw, defaultValue, min, max) : raw);
            }}
          />
        </div>
        <div className="gslider-num">
          <input
            className="gslider-input"
            value={draft}
            disabled={disabled}
            inputMode="decimal"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commit(draft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") {
                setDraft(shown);
                e.currentTarget.blur();
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                nudge(1);
              }
              if (e.key === "ArrowDown") {
                e.preventDefault();
                nudge(-1);
              }
            }}
          />
          {suffix ? <span className="gslider-suffix">{suffix}</span> : null}
          <div className="gslider-steps">
            <button type="button" tabIndex={-1} disabled={disabled} onClick={() => nudge(1)} aria-label={`Increase ${label}`}>
              <ChevronUp size={10} strokeWidth={2.2} />
            </button>
            <button type="button" tabIndex={-1} disabled={disabled} onClick={() => nudge(-1)} aria-label={`Decrease ${label}`}>
              <ChevronDown size={10} strokeWidth={2.2} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
