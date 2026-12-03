import { useMemo, useRef, useState } from "react";
import { useEditorStore } from "../store/editorStore";
import { ClipEffects, TimelineClip } from "../types/editor";
import {
  ANIM_CATEGORIES,
  ANIM_DEFAULT_DURATION,
  ANIM_PRESETS,
  AnimCategory,
  AnimKind,
  AnimPreset,
  animPreset,
} from "../lib/clipAnimations";
import { AnimThumb, FrameBar } from "./library/FrameCards";
import { NumberSlider } from "./ui/NumberSlider";

const KEY: Record<AnimKind, "animIn" | "animOut" | "animCombo"> = {
  in: "animIn",
  out: "animOut",
  combo: "animCombo",
};

/** CapCut-style Animation tab: In / Out / Combo presets for a video clip. */
export function AnimationPanel({ clip, locked }: { clip: TimelineClip; locked: boolean }) {
  const [kind, setKind] = useState<AnimKind>("in");
  const [cat, setCat] = useState<AnimCategory | "all">("trending");
  const updateSelectedEffects = useEditorStore((s) => s.updateSelectedEffects);
  const pushHistory = useEditorStore((s) => s.pushHistory);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const stopTimer = useRef<number | null>(null);

  const fx = clip.effects;
  const current = fx[KEY[kind]] || null;
  const list = useMemo(
    () =>
      ANIM_PRESETS.filter(
        (p) => p.kind === kind && (cat === "all" || p.categories.includes(cat)),
      ),
    [kind, cat],
  );

  const maxDur = kind === "combo" ? 4 : Math.max(0.1, Math.min(5, clip.duration));

  /** Play just the animated part once so the user sees the result. */
  function previewOnTimeline(k: AnimKind, dur: number) {
    if (stopTimer.current) window.clearTimeout(stopTimer.current);
    const end = clip.start + clip.duration;
    let from = clip.start;
    let len = dur + 0.35;
    if (k === "out") from = Math.max(clip.start, end - dur - 0.35);
    if (k === "combo") len = Math.min(clip.duration, dur * 2);
    len = Math.min(len, end - from);
    setPlaying(false);
    setPlayhead(from);
    window.setTimeout(() => setPlaying(true), 30);
    stopTimer.current = window.setTimeout(() => {
      setPlaying(false);
      stopTimer.current = null;
    }, len * 1000 + 60);
  }

  function choose(preset: AnimPreset | null) {
    if (locked) return;
    pushHistory();
    const patch: Partial<ClipEffects> = {};
    if (!preset) {
      patch[KEY[kind]] = null;
      updateSelectedEffects(patch);
      return;
    }
    const duration = Math.min(maxDur, current?.duration ?? ANIM_DEFAULT_DURATION[kind]);
    patch[KEY[kind]] = { id: preset.id, duration };
    // Like CapCut: a Combo replaces In/Out, and In/Out replace a Combo.
    if (kind === "combo") {
      patch.animIn = null;
      patch.animOut = null;
    } else {
      patch.animCombo = null;
    }
    updateSelectedEffects(patch);
    previewOnTimeline(kind, duration);
  }

  const applied = (["in", "out", "combo"] as AnimKind[])
    .map((k) => ({ k, preset: animPreset(fx[KEY[k]]?.id) }))
    .filter((x) => x.preset);

  return (
    <div className="space-y-3">
      <div className="anim-kind-tabs" role="tablist">
        {(["in", "out", "combo"] as AnimKind[]).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={kind === k}
            className={`anim-kind-tab ${kind === k ? "active" : ""}`}
            onClick={() => setKind(k)}
          >
            {k === "in" ? "In" : k === "out" ? "Out" : "Combo"}
            {fx[KEY[k]]?.id ? <span className="anim-kind-dot" /> : null}
          </button>
        ))}
      </div>

      <FrameBar />

      <div className="anim-chips">
        {[{ id: "all" as const, label: "All" }, ...ANIM_CATEGORIES].map((c) => (
          <button
            key={c.id}
            type="button"
            className={`anim-chip ${cat === c.id ? "active" : ""}`}
            onClick={() => setCat(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>

      <div className="anim-grid">
        <button
          type="button"
          className={`anim-card ${!current ? "active" : ""}`}
          onClick={() => choose(null)}
        >
          <AnimThumb preset={null} />
          <span className="anim-card-title">None</span>
        </button>
        {list.map((p) => (
          <button
            key={p.id}
            type="button"
            title={`${p.label} — hover to preview, click to apply`}
            className={`anim-card ${current?.id === p.id ? "active" : ""}`}
            onClick={() => choose(p)}
          >
            <AnimThumb preset={p} />
            <span className="anim-card-title">{p.label}</span>
          </button>
        ))}
      </div>

      {current && (
        <NumberSlider
          label={kind === "combo" ? "Loop length" : "Duration"}
          min={0.1}
          max={maxDur}
          step={0.1}
          suffix="s"
          defaultValue={Math.min(maxDur, ANIM_DEFAULT_DURATION[kind])}
          value={Math.min(maxDur, current.duration)}
          onChange={(duration) => {
            const patch: Partial<ClipEffects> = {};
            patch[KEY[kind]] = { ...current, duration };
            updateSelectedEffects(patch);
          }}
        />
      )}

      <div className="anim-applied">
        {applied.length
          ? applied.map(({ k, preset }) => (
              <span key={k} className="anim-applied-chip">
                {k === "in" ? "In" : k === "out" ? "Out" : "Combo"}: {preset!.label}
              </span>
            ))
          : "No animation on this clip. Hover a card to preview it, click to apply."}
      </div>
    </div>
  );
}
