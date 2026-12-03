import { useEffect, useRef, useState } from "react";
import { useEditorStore } from "../../store/editorStore";
import { useGradeUi } from "../../lib/gradeUi";
import { ColorGrade, normalizeGradeCached } from "../../lib/colorGrade";

type Bound = { x: number; y: number; w: number; h: number };

/**
 * Draws the Adjust-mask outline over the selected clip in the preview and lets
 * the user drag its centre and rotate it. Only shown while the Adjust → Mask
 * tab is open.
 */
export function GradeMaskOverlay({ bound }: { bound: Bound | null }) {
  const maskEdit = useGradeUi((s) => s.maskEdit);
  const clip = useEditorStore((s) =>
    maskEdit ? s.clips.find((c) => c.id === maskEdit.gradeClipId) || null : null,
  );
  const updateClip = useEditorStore((s) => s.updateClip);
  const pushHistory = useEditorStore((s) => s.pushHistory);
  const rootRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  const visible = !!bound && !!clip;
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);

  if (!bound || !clip) return null;
  const g = normalizeGradeCached(clip.effects.grade);
  const m = g.mask;
  if (m.shape === "none") return null;

  // Read the latest grade at write time: drags fire many moves between renders.
  const write = (mask: Partial<ColorGrade["mask"]>) => {
    const cur = useEditorStore.getState().clips.find((c) => c.id === clip.id);
    if (!cur) return;
    const cg = normalizeGradeCached(cur.effects.grade);
    updateClip(cur.id, { effects: { ...cur.effects, grade: { ...cg, mask: { ...cg.mask, ...mask } } } });
  };

  // Everything below is in percent of the preview frame.
  const cx = (bound.x + m.x * bound.w) * 100;
  const cy = (bound.y + m.y * bound.h) * 100;

  const startDrag = (e: React.PointerEvent, mode: "move" | "rotate") => {
    e.preventDefault();
    e.stopPropagation();
    const root = rootRef.current;
    if (!root) return;
    pushHistory();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const onMove = (ev: PointerEvent) => {
      const r = root.getBoundingClientRect();
      const fx = (ev.clientX - r.left) / Math.max(1, r.width);
      const fy = (ev.clientY - r.top) / Math.max(1, r.height);
      if (mode === "move") {
        const nx = (fx - bound.x) / Math.max(1e-4, bound.w);
        const ny = (fy - bound.y) / Math.max(1e-4, bound.h);
        write({
          x: Number(Math.min(1.5, Math.max(-0.5, nx)).toFixed(4)),
          y: Number(Math.min(1.5, Math.max(-0.5, ny)).toFixed(4)),
        });
      } else {
        const px = (cx / 100) * r.width + r.left;
        const py = (cy / 100) * r.height + r.top;
        let deg = (Math.atan2(ev.clientY - py, ev.clientX - px) * 180) / Math.PI + 90;
        if (ev.shiftKey) deg = Math.round(deg / 15) * 15;
        if (deg > 180) deg -= 360;
        write({ rotation: Math.round(deg) });
      }
    };
    const onUp = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  };

  // Shape geometry in real preview pixels so rotation is not skewed.
  const W = Math.max(1, size.w);
  const H = Math.max(1, size.h);
  const bx = (cx / 100) * W;
  const by = (cy / 100) * H;
  const rw = m.w * bound.w * W * 0.5;
  const rh = m.h * bound.h * H * 0.5;
  const long = (W + H) * 3;

  let shape: React.ReactNode = null;
  if (m.shape === "linear") {
    shape = <line x1={-long} y1={0} x2={long} y2={0} />;
  } else if (m.shape === "mirror") {
    shape = (
      <>
        <line x1={-long} y1={-rh} x2={long} y2={-rh} />
        <line x1={-long} y1={rh} x2={long} y2={rh} />
      </>
    );
  } else if (m.shape === "circle") {
    shape = <ellipse cx={0} cy={0} rx={rw} ry={rh} />;
  } else {
    shape = <rect x={-rw} y={-rh} width={rw * 2} height={rh * 2} />;
  }

  return (
    <div ref={rootRef} className="grade-mask-overlay">
      <svg width={W} height={H} className="grade-mask-svg">
        <g transform={`translate(${bx} ${by}) rotate(${m.rotation})`} className={m.invert ? "inverted" : ""}>
          {shape}
        </g>
      </svg>
      <div
        className="grade-mask-handle move"
        style={{ left: `${cx}%`, top: `${cy}%` }}
        title="Drag to move the mask"
        onPointerDown={(e) => startDrag(e, "move")}
      />
      <div
        className="grade-mask-rot-arm"
        style={{ left: `${cx}%`, top: `${cy}%`, transform: `rotate(${m.rotation}deg)` }}
      >
        <div
          className="grade-mask-handle rotate"
          title="Drag to rotate (Shift snaps to 15°)"
          onPointerDown={(e) => startDrag(e, "rotate")}
        />
      </div>
    </div>
  );
}
