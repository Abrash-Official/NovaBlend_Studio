import { ReactNode, useEffect, useRef, useState } from "react";
import { cssFilterForEffect, effectsForLook } from "../../types/editor";
import {
  grabCurrentPreviewFrame,
  pickRandomFrame,
  useLibraryFrame,
} from "../../lib/libraryFrame";
import { AnimPreset, presetStateAt } from "../../lib/clipAnimations";
import { vignetteAngles, vignetteGradient } from "../../lib/lookFilter";
import { useEditorStore } from "../../store/editorStore";
import { IconReset } from "../Icons";

/** "Preview frame" strip: which frame the cards use + how to change it. */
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
            <span>Shuffle</span>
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
            <span>Use current frame</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/** Small search field used by every library panel. */
export function LibrarySearch({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <div className="lib-search">
      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden>
        <circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="M16 16l4.5 4.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <input
        type="search"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onChange("");
          e.stopPropagation(); // keep editor shortcuts (space, delete…) out
        }}
      />
      {value && (
        <button type="button" className="lib-search-x" title="Clear" onClick={() => onChange("")}>
          ×
        </button>
      )}
    </div>
  );
}

/** Case-insensitive match on any of the given words. */
export function matchesSearch(q: string, ...fields: (string | undefined)[]) {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  return s.split(/\s+/).every((w) => hay.includes(w));
}

/**
 * Frame box sized like `object-fit: cover` but keeping the frame's own
 * proportions, so overlays (vignette) cover the whole frame exactly as the
 * preview draws them.
 */
function CoverBox({ aspect, boxAspect, children }: { aspect: number; boxAspect: number; children: ReactNode }) {
  const wide = aspect > boxAspect;
  return (
    <div
      className="frame-cover"
      style={
        wide
          ? { height: "100%", width: `${(aspect / boxAspect) * 100}%` }
          : { width: "100%", height: `${(boxAspect / aspect) * 100}%` }
      }
    >
      {children}
    </div>
  );
}

/**
 * Card image for a filter / effect: the real frame with EXACTLY the look the
 * preview applies when this card is used (same values, same vignette).
 */
export function LookThumb({ effectId, fallback }: { effectId: string; fallback: ReactNode }) {
  const { frame } = useLibraryFrame();
  if (!frame) return <>{fallback}</>;
  const fx = effectsForLook(effectId);
  const grad = vignetteGradient(vignetteAngles(effectId, fx));
  return (
    <div className="frame-thumb" aria-hidden>
      <CoverBox aspect={frame.aspect || 16 / 9} boxAspect={16 / 10}>
        <img
          src={frame.url}
          alt=""
          draggable={false}
          style={{ filter: cssFilterForEffect(effectId, fx) }}
        />
        {grad && <div className="frame-vignette" style={{ backgroundImage: grad }} />}
      </CoverBox>
    </div>
  );
}

/**
 * Card image for an animation: still frame; plays the animation while hovered
 * (only the hovered card runs, one rAF loop).
 */
export function AnimThumb({ preset, intensity = 1 }: { preset: AnimPreset | null; intensity?: number }) {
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
      const st = presetStateAt(preset, p, intensity);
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
  }, [hover, preset, intensity]);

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
