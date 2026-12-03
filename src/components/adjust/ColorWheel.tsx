import { useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { WheelValue } from "../../lib/colorGrade";
import { GradeSlider } from "./GradeSlider";

type Props = {
  title: string;
  hint: string;
  value: WheelValue;
  disabled?: boolean;
  onBegin: () => void;
  onChange: (v: WheelValue) => void;
};

// Hue at a math angle H (0° = right, counter-clockwise) sits at CSS conic
// angle 90° − H (0° = top, clockwise). Same mapping as colorGrade.wheelTint.
const WHEEL_BG = (() => {
  const stops: string[] = [];
  for (let a = 0; a <= 360; a += 30) {
    const hue = (((90 - a) % 360) + 360) % 360;
    stops.push(`hsl(${hue} 85% 55%) ${a}deg`);
  }
  return `radial-gradient(circle, rgba(128,128,132,1) 0%, rgba(128,128,132,0) 72%), conic-gradient(${stops.join(", ")})`;
})();

/** Lift / gamma / gain / offset wheel with a draggable puck + brightness slider. */
export function ColorWheel({ title, hint, value, disabled, onBegin, onChange }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const setFromEvent = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const rad = r.width / 2;
    let x = (e.clientX - (r.left + rad)) / rad;
    let y = -(e.clientY - (r.top + rad)) / rad;
    const len = Math.hypot(x, y);
    if (len > 1) {
      x /= len;
      y /= len;
    }
    // Fine control: the outer ring is the full strength, keep 3 decimals
    onChange({ ...value, x: Number(x.toFixed(3)), y: Number(y.toFixed(3)) });
  };

  const isZero = Math.hypot(value.x, value.y) < 1e-3 && Math.abs(value.lum) < 1e-3;
  const strength = Math.round(Math.min(1, Math.hypot(value.x, value.y)) * 100);
  const hueDeg = Math.round(((Math.atan2(value.y, value.x) * 180) / Math.PI + 360) % 360);

  return (
    <div className={`cwheel${disabled ? " disabled" : ""}`}>
      <div className="cwheel-head">
        <span className="cwheel-title" title={hint}>
          {title}
        </span>
        <button
          type="button"
          className="icon-btn-sm"
          title={`Reset ${title}`}
          disabled={disabled || isZero}
          onClick={() => {
            onBegin();
            onChange({ x: 0, y: 0, lum: 0 });
          }}
        >
          <RotateCcw size={12} />
        </button>
      </div>
      <div
        ref={ref}
        className={`cwheel-disc${dragging ? " dragging" : ""}`}
        style={{ backgroundImage: WHEEL_BG }}
        onPointerDown={(e) => {
          if (disabled || e.button !== 0) return;
          e.preventDefault();
          onBegin();
          setDragging(true);
          e.currentTarget.setPointerCapture(e.pointerId);
          setFromEvent(e);
        }}
        onPointerMove={(e) => dragging && setFromEvent(e)}
        onPointerUp={() => setDragging(false)}
        onPointerCancel={() => setDragging(false)}
        onDoubleClick={() => {
          onBegin();
          onChange({ ...value, x: 0, y: 0 });
        }}
      >
        <span className="cwheel-cross" />
        <span
          className="cwheel-puck"
          style={{
            left: `${50 + value.x * 50}%`,
            top: `${50 - value.y * 50}%`,
          }}
        />
      </div>
      <div className="cwheel-readout">
        {strength > 0 ? `${hueDeg}° · ${strength}%` : "Neutral"}
      </div>
      <GradeSlider
        label="Brightness"
        value={value.lum}
        min={-100}
        max={100}
        disabled={disabled}
        track="linear-gradient(90deg, #050506, #8a8d98, #f4f5f7)"
        onBegin={onBegin}
        onChange={(lum) => onChange({ ...value, lum })}
      />
    </div>
  );
}
