import { useMemo, useRef, useState } from "react";
import { useEditorStore } from "../store/editorStore";
import { ClipEffects, TimelineClip } from "../types/editor";
import {
  ANIM_CATEGORIES,
  ANIM_DEFAULT_DURATION,
  ANIM_INTENSITY_RANGE,
  ANIM_PRESETS,
  AnimCategory,
  AnimKind,
  AnimPreset,
  ClipAnim,
  animPreset,
} from "../lib/clipAnimations";
import { beginLibraryDrag } from "../lib/libraryDrag";
import { useLibraryFrame } from "../lib/libraryFrame";
import { AnimThumb, FrameBar, LibrarySearch, matchesSearch } from "./library/FrameCards";
import { NumberSlider } from "./ui/NumberSlider";

const KEY: Record<AnimKind, "animIn" | "animOut" | "animCombo"> = {
  in: "animIn",
  out: "animOut",
  combo: "animCombo",
};
const KIND_LABEL: Record<AnimKind, string> = { in: "In", out: "Out", combo: "Combo" };

/** Patch that puts `preset` on a clip (Combo replaces In/Out and vice versa). */
export function animPatchFor(
  clip: TimelineClip,
  kind: AnimKind,
  preset: AnimPreset | null,
): Partial<ClipEffects> {
  const patch: Partial<ClipEffects> = {};
  if (!preset) {
    patch[KEY[kind]] = null;
    return patch;
  }
  const prev = clip.effects[KEY[kind]];
  const maxDur = kind === "combo" ? 4 : Math.max(0.1, Math.min(5, clip.duration));
  const anim: ClipAnim = {
    id: preset.id,
    duration: Math.min(maxDur, prev?.duration ?? ANIM_DEFAULT_DURATION[kind]),
    intensity: prev?.intensity ?? 1,
  };
  patch[KEY[kind]] = anim;
  if (kind === "combo") {
    patch.animIn = null;
    patch.animOut = null;
  } else {
    patch.animCombo = null;
  }
  return patch;
}

/** CapCut-style Animation tab: In / Out / Combo presets for a video clip. */
export function AnimationPanel({ clip, locked }: { clip: TimelineClip; locked: boolean }) {
  const [kind, setKind] = useState<AnimKind>("in");
  const [cat, setCat] = useState<AnimCategory | "all">("all");
  const [query, setQuery] = useState("");
  const updateClip = useEditorStore((s) => s.updateClip);
  const pushHistory = useEditorStore((s) => s.pushHistory);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);
  const setPlaying = useEditorStore((s) => s.setPlaying);
  const selectClip = useEditorStore((s) => s.selectClip);
  const setStatus = useEditorStore((s) => s.setStatus);
  const { frame } = useLibraryFrame();
  const stopTimer = useRef<number | null>(null);

  const fx = clip.effects;
  const current = fx[KEY[kind]] || null;
  const list = useMemo(
    () =>
      ANIM_PRESETS.filter(
        (p) =>
          p.kind === kind &&
          (query.trim() ? true : cat === "all" || p.categories.includes(cat)) &&
          matchesSearch(query, p.label, ...p.categories),
      ),
    [kind, cat, query],
  );

  const maxDur = kind === "combo" ? 4 : Math.max(0.1, Math.min(5, clip.duration));

  /** Play just the animated part once so the user sees the result. */
  function previewOnTimeline(target: TimelineClip, k: AnimKind, dur: number) {
    if (stopTimer.current) window.clearTimeout(stopTimer.current);
    const end = target.start + target.duration;
    let from = target.start;
    let len = dur + 0.35;
    if (k === "out") from = Math.max(target.start, end - dur - 0.35);
    if (k === "combo") len = Math.min(target.duration, dur * 2);
    len = Math.min(len, end - from);
    setPlaying(false);
    setPlayhead(from);
    window.setTimeout(() => setPlaying(true), 30);
    stopTimer.current = window.setTimeout(() => {
      setPlaying(false);
      stopTimer.current = null;
    }, len * 1000 + 60);
  }

  function apply(target: TimelineClip, preset: AnimPreset | null) {
    const st = useEditorStore.getState();
    const track = st.tracks.find((t) => t.index === target.trackIndex);
    if (track?.locked) {
      setStatus("Track is locked");
      return;
    }
    pushHistory();
    const patch = animPatchFor(target, kind, preset);
    const fresh = st.clips.find((c) => c.id === target.id) || target;
    updateClip(target.id, { effects: { ...fresh.effects, ...patch } });
    if (preset) {
      const a = patch[KEY[kind]] as ClipAnim;
      previewOnTimeline(fresh, kind, a.duration);
      setStatus(`${KIND_LABEL[kind]} animation “${preset.label}” on ${target.name}`);
    }
  }

  function setCurrent(next: Partial<ClipAnim>) {
    if (!current) return;
    const patch: Partial<ClipEffects> = {};
    patch[KEY[kind]] = { ...current, ...next };
    updateClip(clip.id, { effects: { ...clip.effects, ...patch } });
  }

  function card(p: AnimPreset | null) {
    const active = p ? current?.id === p.id : !current;
    return (
      <button
        key={p?.id ?? "none"}
        type="button"
        title={
          p
            ? `${p.label} — hover: preview · click: apply · drag onto any video clip on the timeline`
            : "Remove this animation"
        }
        className={`anim-card ${active ? "active" : ""}`}
        onClick={() => !locked && apply(clip, p)}
        onPointerDown={(e) => {
          if (!p) return;
          beginLibraryDrag(e, {
            label: p.label,
            image: frame?.url,
            hint: (pt) => {
              const c = pt.clipId && useEditorStore.getState().clips.find((x) => x.id === pt.clipId);
              return c && c.trackKind === "video" ? `${KIND_LABEL[kind]} on ${c.name}` : null;
            },
            onDrop: (pt) => {
              const c = useEditorStore.getState().clips.find((x) => x.id === pt.clipId);
              if (!c) return;
              apply(c, p);
              selectClip(c.id);
            },
          });
        }}
      >
        <AnimThumb preset={p} intensity={p && active ? current?.intensity ?? 1 : 1} />
        <span className="anim-card-title">{p ? p.label : "None"}</span>
      </button>
    );
  }

  const applied = (["in", "out", "combo"] as AnimKind[])
    .map((k) => ({ k, anim: fx[KEY[k]], preset: animPreset(fx[KEY[k]]?.id) }))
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
            {KIND_LABEL[k]}
            {fx[KEY[k]]?.id ? <span className="anim-kind-dot" /> : null}
          </button>
        ))}
      </div>

      {current && (
        <div className="anim-tune">
          <div className="anim-tune-title">
            {KIND_LABEL[kind]}: {animPreset(current.id)?.label}
          </div>
          <NumberSlider
            label={kind === "combo" ? "Speed (loop length)" : "Duration"}
            min={0.1}
            max={maxDur}
            step={0.1}
            suffix="s"
            defaultValue={Math.min(maxDur, ANIM_DEFAULT_DURATION[kind])}
            value={Math.min(maxDur, current.duration)}
            onChange={(duration) => setCurrent({ duration })}
          />
          <NumberSlider
            label="Intensity"
            min={ANIM_INTENSITY_RANGE.min * 100}
            max={ANIM_INTENSITY_RANGE.max * 100}
            step={5}
            suffix="%"
            defaultValue={100}
            value={Math.round((current.intensity ?? 1) * 100)}
            onChange={(v) => setCurrent({ intensity: v / 100 })}
          />
          <button
            type="button"
            className="frame-bar-btn"
            onClick={() => previewOnTimeline(clip, kind, current.duration)}
          >
            ▶ Preview on clip
          </button>
        </div>
      )}

      <FrameBar />
      <LibrarySearch value={query} onChange={setQuery} placeholder={`Search ${KIND_LABEL[kind]} animations`} />

      {!query.trim() && (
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
      )}

      <div className="anim-grid">
        {!query.trim() && card(null)}
        {list.map((p) => card(p))}
      </div>
      {!list.length && <p className="lib-empty">No animations match “{query}”.</p>}

      <div className="anim-applied">
        {applied.length
          ? applied.map(({ k, anim, preset }) => (
              <span key={k} className="anim-applied-chip">
                {KIND_LABEL[k]}: {preset!.label} · {anim!.duration.toFixed(1)}s ·{" "}
                {Math.round((anim!.intensity ?? 1) * 100)}%
              </span>
            ))
          : "Hover a card to preview it, click to apply, or drag it onto any clip on the timeline."}
      </div>
    </div>
  );
}
