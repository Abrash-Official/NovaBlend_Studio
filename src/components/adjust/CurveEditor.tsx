import { useMemo, useRef, useState } from "react";
import { CurveChannel, CurvePoint, evalCurve, sortCurve } from "../../lib/colorGrade";

const CHANNEL_COLOR: Record<CurveChannel, string> = {
  master: "#e8e9ec",
  red: "#ef5b5b",
  green: "#4fc86a",
  blue: "#4f86f7",
};

type Props = {
  channel: CurveChannel;
  curves: Record<CurveChannel, CurvePoint[]>;
  disabled?: boolean;
  onBegin: () => void;
  onChange: (points: CurvePoint[]) => void;
};

const SIZE = 256;
const HIT = 9;

function pathFor(points: CurvePoint[]) {
  const pts: string[] = [];
  for (let i = 0; i <= 96; i++) {
    const x = i / 96;
    const y = Math.min(1, Math.max(0, evalCurve(points, x)));
    pts.push(`${(x * SIZE).toFixed(1)},${((1 - y) * SIZE).toFixed(1)}`);
  }
  return `M${pts.join("L")}`;
}

/**
 * Tone-curve editor. Click to add a point, drag to move, double-click or
 * right-click a point to remove it. End points move vertically only.
 */
export function CurveEditor({ channel, curves, disabled, onBegin, onChange }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const points = useMemo(() => sortCurve(curves[channel]), [curves, channel]);

  const toLocal = (e: React.PointerEvent | React.MouseEvent): CurvePoint => {
    const r = svgRef.current!.getBoundingClientRect();
    const x = (e.clientX - r.left) / Math.max(1, r.width);
    const y = 1 - (e.clientY - r.top) / Math.max(1, r.height);
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  };

  const hitIndex = (e: React.PointerEvent | React.MouseEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    const sx = r.width;
    const sy = r.height;
    let best = -1;
    let bestD = HIT;
    points.forEach((p, i) => {
      const dx = (p[0] * sx + r.left - e.clientX);
      const dy = ((1 - p[1]) * sy + r.top - e.clientY);
      const d = Math.hypot(dx, dy);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    });
    return best;
  };

  const removePoint = (i: number) => {
    if (i <= 0 || i >= points.length - 1) return;
    onBegin();
    onChange(points.filter((_, j) => j !== i));
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    let idx = hitIndex(e);
    onBegin();
    if (idx < 0) {
      const p = toLocal(e);
      const next = sortCurve([...points, p]);
      idx = next.findIndex((q) => q[0] === p[0] && q[1] === p[1]);
      onChange(next);
    }
    setDrag(idx);
    svgRef.current?.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (drag === null || disabled) return;
    const [x, y] = toLocal(e);
    const next = points.map((p) => [...p] as CurvePoint);
    const last = next.length - 1;
    if (drag === 0) next[0] = [0, y];
    else if (drag === last) next[last] = [1, y];
    else {
      const lo = next[drag - 1][0] + 0.01;
      const hi = next[drag + 1][0] - 0.01;
      next[drag] = [Math.min(hi, Math.max(lo, x)), y];
    }
    onChange(next);
  };

  const endDrag = (e: React.PointerEvent<SVGSVGElement>) => {
    if (drag === null) return;
    setDrag(null);
    try {
      svgRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const color = CHANNEL_COLOR[channel];

  return (
    <svg
      ref={svgRef}
      className={`curve-editor${disabled ? " disabled" : ""}`}
      viewBox={`0 0 ${SIZE} ${SIZE}`}
      preserveAspectRatio="none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={(e) => removePoint(hitIndex(e))}
      onContextMenu={(e) => {
        e.preventDefault();
        removePoint(hitIndex(e));
      }}
    >
      {[0.25, 0.5, 0.75].map((g) => (
        <g key={g} className="curve-grid">
          <line x1={g * SIZE} y1={0} x2={g * SIZE} y2={SIZE} />
          <line x1={0} y1={g * SIZE} x2={SIZE} y2={g * SIZE} />
        </g>
      ))}
      <line className="curve-diagonal" x1={0} y1={SIZE} x2={SIZE} y2={0} />
      {(Object.keys(CHANNEL_COLOR) as CurveChannel[])
        .filter((c) => c !== channel)
        .map((c) => (
          <path key={c} d={pathFor(curves[c])} className="curve-ghost" style={{ stroke: CHANNEL_COLOR[c] }} />
        ))}
      <path d={pathFor(points)} className="curve-line" style={{ stroke: color }} />
      {points.map((p, i) => (
        <circle
          key={i}
          cx={p[0] * SIZE}
          cy={(1 - p[1]) * SIZE}
          r={drag === i ? 6 : 5}
          className="curve-point"
          style={{ stroke: color }}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

export { CHANNEL_COLOR };
