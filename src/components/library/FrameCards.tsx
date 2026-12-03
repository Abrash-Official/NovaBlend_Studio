import { ReactNode, useEffect, useRef, useState } from "react";
import { cssFilterForEffect, DEFAULT_EFFECTS } from "../../types/editor";
import {
  grabCurrentPreviewFrame,
  pickRandomFrame,
  useLibraryFrame,
} from "../../lib/libraryFrame";
import { AnimPreset, presetStateAt } from "../../lib/clipAnimations";
import { useEditorStore } from "../../store/editorStore";
import { IconReset } from "../Icons";

/** "Preview frame" strip: shows which frame the cards use + how to change it. */
export function FrameBar() {
  const { frame, busy } = useLibraryFrame();
  const setStatus = useEditorStore((s) => s.setStatus);
  return (
    <div className="frame-bar">
      <div className="frame-bar-thumb">
        {frame ? <img src={frame.url} alt="" draggable={false} /> : null}
      </div>
      <div className="frame-bar-meta">
        <div className="frame-bar-label" title={frame?.label}>
          {busy ? "Grabbing a frame…" : frame ? frame.label : "No video on the timeline"}
        </div>
        <div className="frame-bar-actions">
          <button
            type="button"
            className="frame-bar-btn"
            disabled={busy}
            title="Pick another random frame"
            onClick={() => void pickRandomFrame()}
          >
            <IconReset size={11} />
            Shuffle
          </button>
          <button
            type="button"
            className="frame-bar-btn primary"
            title="Use the frame shown in the preview right now"
            onClick={() => {
              if (!grabCurrentPreviewFrame()) {
                setStatus("Move the playhead onto a video clip first");
              }
            }}
          >
            Use current frame
          </button>
        </div>
      </div>
    </div>
  );
}

/** Card image for a filter / effect look: the real frame with that look. */
export function LookThumb({ effectId, fallback }: { effectId: string; fallback: ReactNode }) {
  const { frame } = useLibraryFrame();
  if (!frame) return <>{fallback}</>;
  return (
    <div className="frame-thumb" aria-hidden>
      <img
        src={frame.url}
        alt=""
        draggable={false}
        style={{ filter: cssFilterForEffect(effectId, DEFAULT_EFFECTS()) }}
      />
      {effectId === "vignette" && <div className="filter-thumb-vignette" />}
    </div>
  );
}

/**
 * Card image for an animation: still frame; plays the animation while hovered
 * (only the hovered card runs, one rAF loop).
 */
export function AnimThumb({ preset }: { preset: AnimPreset | null }) {
  const { frame } = useLibraryFrame();
  const imgRef = useRef<HTMLImageElement>(null);
  const [hover, setHover] = useState(false);

  useEffect(() => {
    const img = imgRef.current;
    if (!img) return;
    const still = () => {
      img.style.transform = "";
      img.style.opacity = "";
      img.style.filter = "";
    };
    if (!hover || !preset) {
      still();
      return;
    }
    const cycle = preset.kind === "combo" ? 1400 : 900;
    const hold = preset.kind === "combo" ? 0 : 450;
    const t0 = performance.now();
    let raf = 0;
    const tick = (now: number) => {
      const el = (now - t0) % (cycle + hold);
      const p = Math.min(1, el / cycle);
      const st = presetStateAt(preset, p);
      img.style.transform = `translate(${(st.x * 100).toFixed(2)}%, ${(st.y * 100).toFixed(2)}%) rotate(${st.r.toFixed(2)}deg) scale(${st.sx.toFixed(3)}, ${st.sy.toFixed(3)})`;
      img.style.opacity = String(Math.max(0, Math.min(1, st.a)));
      img.style.filter = Math.abs(st.b - 1) > 0.001 ? `brightness(${st.b.toFixed(3)})` : "";
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      still();
    };
  }, [hover, preset]);

  return (
    <div
      className="frame-thumb anim-thumb"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {frame ? (
        <img ref={imgRef} src={frame.url} alt="" draggable={false} />
      ) : (
        <div ref={imgRef as never} className="anim-thumb-placeholder" />
      )}
      {!preset && <div className="anim-thumb-none">⊘</div>}
    </div>
  );
}
