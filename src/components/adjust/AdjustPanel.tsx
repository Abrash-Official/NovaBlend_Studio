import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ChevronDown,
  ChevronRight,

  ImagePlus,
  Minus,
  Plus,
  RectangleHorizontal,
  RotateCcw,
  Circle,
  Ban,
  Columns2,
  Crosshair,
  Trash2,
  Wand2,
  Layers,
} from "lucide-react";
import { useEditorStore } from "../../store/editorStore";
import { adjustAppliesToTrack, findScopedAdjustFor, isAdjustClip } from "../../lib/adjustLayers";
import { TimelineClip } from "../../types/editor";
import {
  ADJUST_DEFAULTS,
  AdjustValues,
  BUILTIN_LUTS,
  ColorGrade,
  CurveChannel,
  CurvePoint,
  FrameStats,
  GradeMaskShape,
  GradePreset,
  HSL_BANDS,
  HslBand,
  WheelId,
  computeAutoParams,
  computeCorrectionGains,
  computeMatch,
  defaultGrade,
  gradeIsActive,
  hueCss,
  loadGradePresets,
  loadUserLut,
  normalizeGradeCached,
  sampleImageFile,
  sampleImageSource,
  saveGradePresets,
} from "../../lib/colorGrade";
import { getPreviewVideo } from "../../lib/previewVideos";
import { useGradeUi } from "../../lib/gradeUi";
import { GradeSlider } from "./GradeSlider";
import { CurveEditor, CHANNEL_COLOR } from "./CurveEditor";
import { ColorWheel } from "./ColorWheel";

type SubTab = "basic" | "hsl" | "curves" | "wheels" | "mask";

const SUBTABS: { id: SubTab; label: string }[] = [
  { id: "basic", label: "Basic" },
  { id: "hsl", label: "HSL" },
  { id: "curves", label: "Curves" },
  { id: "wheels", label: "Color wheel" },
  { id: "mask", label: "Mask" },
];

/* Slider tracks (CapCut-style coloured rails) */
const TRACK = {
  temp: "linear-gradient(90deg, #2f5cff, #9aa3b5 50%, #ffd23a)",
  tint: "linear-gradient(90deg, #26c24a, #9aa3b5 50%, #e044e0)",
  saturation: "linear-gradient(90deg, #6b6b70, #e0413f)",
  light: "linear-gradient(90deg, #08080a, #f4f5f7)",
};

type SliderDef = {
  key: keyof AdjustValues;
  label: string;
  min: number;
  max: number;
  track?: string;
};

const ADJUST_GROUPS: { title: string; items: SliderDef[] }[] = [
  {
    title: "Color",
    items: [
      { key: "temp", label: "Temp", min: -100, max: 100, track: TRACK.temp },
      { key: "tint", label: "Tint", min: -100, max: 100, track: TRACK.tint },
      { key: "saturation", label: "Saturation", min: -100, max: 100, track: TRACK.saturation },
    ],
  },
  {
    title: "Lightness",
    items: [
      { key: "exposure", label: "Exposure", min: -100, max: 100, track: TRACK.light },
      { key: "contrast", label: "Contrast", min: -100, max: 100 },
      { key: "highlights", label: "Highlight", min: -100, max: 100 },
      { key: "shadows", label: "Shadow", min: -100, max: 100 },
      { key: "whites", label: "Whites", min: -100, max: 100 },
      { key: "blacks", label: "Blacks", min: -100, max: 100 },
      { key: "brilliance", label: "Brilliance", min: -100, max: 100 },
    ],
  },
  {
    title: "Effects",
    items: [
      { key: "sharpen", label: "Sharpen", min: 0, max: 100 },
      { key: "clarity", label: "Clarity", min: 0, max: 100 },
      { key: "particles", label: "Particles", min: 0, max: 100 },
      { key: "fade", label: "Fade", min: 0, max: 100 },
      { key: "vignette", label: "Vignette", min: -100, max: 100 },
    ],
  },
];

const WHEELS: { id: WheelId; title: string; hint: string }[] = [
  { id: "lift", title: "Shadows", hint: "Lift: tints and brightens the dark tones" },
  { id: "gamma", title: "Midtones", hint: "Gamma: tints and brightens the middle tones" },
  { id: "gain", title: "Highlights", hint: "Gain: tints and brightens the bright tones" },
  { id: "offset", title: "Offset", hint: "Offset: shifts every tone equally" },
];

const MASK_SHAPES: { id: GradeMaskShape; label: string; icon: ReactNode }[] = [
  { id: "none", label: "None", icon: <Ban size={16} /> },
  { id: "linear", label: "Linear", icon: <Minus size={16} /> },
  { id: "mirror", label: "Mirror", icon: <Columns2 size={16} style={{ transform: "rotate(90deg)" }} /> },
  { id: "circle", label: "Circle", icon: <Circle size={16} /> },
  { id: "rectangle", label: "Rectangle", icon: <RectangleHorizontal size={16} /> },
];

/* --------------------------------------------------------------------- */

function Section({
  title,
  enabled,
  onToggle,
  onReset,
  canReset,
  defaultOpen = true,
  children,
  badge,
}: {
  title: string;
  enabled: boolean;
  onToggle: (v: boolean) => void;
  onReset: () => void;
  canReset: boolean;
  defaultOpen?: boolean;
  badge?: ReactNode;
  children: ReactNode;
}) {
  const [openState, setOpen] = useState(defaultOpen);
  return (
    <section className={`adj-section${enabled ? "" : " off"}`}>
      <div className="adj-section-head">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => onToggle(e.target.checked)}
          aria-label={`Enable ${title}`}
        />
        <button type="button" className="adj-section-title" onClick={() => setOpen(!openState)}>
          {title}
          {badge}
          {openState ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        <button
          type="button"
          className="icon-btn-sm ml-auto"
          title={`Reset ${title}`}
          disabled={!canReset}
          onClick={onReset}
        >
          <RotateCcw size={13} />
        </button>
      </div>
      {openState && <div className="adj-section-body">{children}</div>}
    </section>
  );
}

/* --------------------------------------------------------------------- */

/**
 * Adjust panel. `clip` is the selected clip: either a video clip (its grade is
 * kept in an adjustment clip on the FX track, created on the first change) or
 * an adjustment-layer clip itself.
 */
export function AdjustPanel({ clip, locked }: { clip: TimelineClip; locked: boolean }) {
  const updateSelectedEffects = useEditorStore((s) => s.updateSelectedEffects);
  const updateClip = useEditorStore((s) => s.updateClip);
  const addAdjustmentClip = useEditorStore((s) => s.addAdjustmentClip);
  const selectClip = useEditorStore((s) => s.selectClip);
  const pushHistory = useEditorStore((s) => s.pushHistory);
  const setStatus = useEditorStore((s) => s.setStatus);
  const clips = useEditorStore((s) => s.clips);
  const tracks = useEditorStore((s) => s.tracks);
  const playhead = useEditorStore((s) => s.playhead);
  const setMaskEdit = useGradeUi((s) => s.setMaskEdit);

  const isLayer = isAdjustClip(clip);
  /** Adjustment clip being edited (null until the first change on a video clip). */
  const layer = isLayer ? clip : findScopedAdjustFor(clips, tracks, clip, playhead);
  /** Video clip used for frame analysis and the preview mask handles. */
  const videoClip = useMemo(() => {
    if (!isLayer) return clip;
    const t = playhead >= clip.start && playhead < clip.start + clip.duration ? playhead : clip.start;
    return (
      clips
        .filter(
          (c) =>
            c.trackKind === "video" &&
            t >= c.start &&
            t < c.start + c.duration &&
            adjustAppliesToTrack(clip, tracks.find((tr) => tr.index === c.trackIndex), tracks),
        )
        .sort((a, b) => a.trackIndex - b.trackIndex)[0] || null
    );
  }, [isLayer, clip, clips, tracks, playhead]);
  const createdRef = useRef<string | null>(null);
  useEffect(() => {
    createdRef.current = null;
  }, [clip.id]);

  const g = normalizeGradeCached(layer?.effects.grade ?? (!isLayer ? clip.effects.grade : undefined));
  const videoTrack = !isLayer ? tracks.find((t) => t.index === clip.trackIndex) : undefined;
  const [tab, setTab] = useState<SubTab>("basic");
  const [hslBand, setHslBand] = useState<HslBand>("red");
  const [curveCh, setCurveCh] = useState<CurveChannel>("master");
  const [presets, setPresets] = useState<GradePreset[]>(() => loadGradePresets());
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  // Preview mask handles only while the Mask sub-tab is open.
  const layerId = layer?.id ?? null;
  const videoClipId = videoClip?.id ?? null;
  useEffect(() => {
    setMaskEdit(tab === "mask" && layerId ? { gradeClipId: layerId, videoClipId } : null);
    return () => setMaskEdit(null);
  }, [tab, layerId, videoClipId, setMaskEdit]);

  const begin = useCallback(() => pushHistory(), [pushHistory]);

  /** Write a new grade (optionally with an undo snapshot first). */
  const setGrade = useCallback(
    (next: ColorGrade, history = false) => {
      if (locked) return;
      if (history) pushHistory();
      const st = useEditorStore.getState();
      const target =
        (layer && st.clips.find((c) => c.id === layer.id)) ||
        (createdRef.current && st.clips.find((c) => c.id === createdRef.current)) ||
        null;
      if (target) {
        updateClip(target.id, { effects: { ...target.effects, grade: next } });
        return;
      }
      // First change on a video clip: put the grade on the timeline as an
      // adjustment clip spanning this clip, limited to its video track.
      if (!history) pushHistory();
      const id = addAdjustmentClip({
        grade: next,
        start: clip.start,
        duration: clip.duration,
        trackId: videoTrack?.id,
      });
      if (id) {
        createdRef.current = id;
        if (clip.effects.grade) {
          const { grade: _old, ...rest } = clip.effects;
          void _old;
          updateClip(clip.id, { effects: rest as TimelineClip["effects"] });
        }
      }
    },
    [locked, pushHistory, layer, updateClip, addAdjustmentClip, clip, videoTrack],
  );

  function patch<K extends keyof ColorGrade>(key: K, value: Partial<ColorGrade[K]>, history = false) {
    const cur = g[key] as object;
    setGrade({ ...g, [key]: { ...cur, ...value } } as ColorGrade, history);
  }

  /* ---------------- frame sampling helpers ---------------- */

  function sampleClipFrame(target: TimelineClip): { stats: FrameStats; thumb: string } | null {
    const video = getPreviewVideo(target.id);
    if (!video) return null;
    try {
      return sampleImageSource(video, video.videoWidth, video.videoHeight);
    } catch (e) {
      setStatus(`Could not read the frame: ${e}`);
      return null;
    }
  }

  function needFrameMessage() {
    setStatus("Move the playhead onto this clip so its frame is loaded, then try again");
  }

  function runAuto(enable = true) {
    if (!videoClip) return setStatus("Put the playhead over a video under this adjustment first");
    const s = sampleClipFrame(videoClip);
    if (!s) return needFrameMessage();
    patch("auto", { enabled: enable, params: computeAutoParams(s.stats) }, true);
    setStatus("Auto adjust: analysed the current frame");
  }

  function runCorrection(enable = true) {
    if (!videoClip) return setStatus("Put the playhead over a video under this adjustment first");
    const s = sampleClipFrame(videoClip);
    if (!s) return needFrameMessage();
    patch("correction", { enabled: enable, gains: computeCorrectionGains(s.stats) }, true);
    setStatus("Color correction: removed the colour cast of the current frame");
  }

  function applyReference(ref: { stats: FrameStats; thumb: string }, label: string) {
    const src = videoClip ? sampleClipFrame(videoClip) : null;
    const refStats = { mean: ref.stats.mean, std: ref.stats.std };
    if (!src) {
      patch("match", { ref: refStats, thumb: ref.thumb, label }, true);
      setStatus("Reference saved. Move the playhead onto this clip and press Match to apply it");
      return;
    }
    const m = computeMatch(src.stats, ref.stats);
    patch("match", { enabled: true, ref: refStats, thumb: ref.thumb, label, gain: m.gain, offset: m.offset }, true);
    setStatus(`Color match: matched to ${label}`);
  }

  function captureReferenceAtPlayhead() {
    const st = useEditorStore.getState();
    const t = st.playhead;
    const hidden = new Set(st.tracks.filter((tr) => tr.hidden).map((tr) => tr.index));
    const under = st.clips
      .filter((c) => c.trackKind === "video" && !hidden.has(c.trackIndex) && t >= c.start && t < c.start + c.duration)
      .sort((a, b) => a.trackIndex - b.trackIndex);
    const ref = under.find((c) => c.id !== videoClip?.id) || under[0];
    if (!ref) return setStatus("No video under the playhead to use as a reference");
    const s = sampleClipFrame(ref);
    if (!s) return setStatus("The reference frame is not loaded yet. Try again in a moment");
    applyReference(s, ref.id === videoClip?.id ? `frame at ${t.toFixed(2)}s` : ref.name);
  }

  async function importReferenceImage() {
    const picked = await open({
      multiple: false,
      filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png", "webp", "bmp"] }],
    });
    if (!picked || Array.isArray(picked)) return;
    setBusy("match");
    try {
      const s = await sampleImageFile(picked);
      applyReference(s, picked.split(/[\\/]/).pop() || "image");
    } catch (e) {
      setStatus(`Could not read that image: ${e}`);
    } finally {
      setBusy(null);
    }
  }

  function rematch() {
    if (!g.match.ref) return;
    const src = videoClip ? sampleClipFrame(videoClip) : null;
    if (!src) return needFrameMessage();
    const m = computeMatch(src.stats, { ...src.stats, mean: g.match.ref.mean, std: g.match.ref.std });
    patch("match", { enabled: true, gain: m.gain, offset: m.offset }, true);
  }

  async function importCube() {
    const picked = await open({ multiple: false, filters: [{ name: "3D LUT", extensions: ["cube"] }] });
    if (!picked || Array.isArray(picked)) return;
    setBusy("lut");
    try {
      const lut = await loadUserLut(picked);
      const name = lut.title || picked.split(/[\\/]/).pop() || "LUT";
      patch("lut", { enabled: true, id: "file", path: picked, name }, true);
      setStatus(`LUT loaded: ${name} (${lut.size}³)`);
    } catch (e) {
      setStatus(`Could not load LUT: ${e instanceof Error ? e.message : e}`);
    } finally {
      setBusy(null);
    }
  }

  /* ---------------- presets / apply to all ---------------- */

  function savePreset() {
    const name = presetName.trim();
    if (!name) return;
    const list = [
      ...presets.filter((p) => p.name !== name),
      { id: `p_${Date.now().toString(36)}`, name, grade: g },
    ];
    setPresets(list);
    saveGradePresets(list);
    setSavingPreset(false);
    setPresetName("");
    setStatus(`Saved preset "${name}"`);
  }

  function applyPreset(id: string) {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    setGrade(normalizeGradeCached(p.grade), true);
    setStatus(`Applied preset "${p.name}"`);
  }

  function deletePreset(id: string) {
    const list = presets.filter((p) => p.id !== id);
    setPresets(list);
    saveGradePresets(list);
  }

  /** Stretch this adjustment over the whole timeline and every video track. */
  function applyToAll() {
    const st = useEditorStore.getState();
    const end = Math.max(0, ...st.clips.filter((c) => c.trackKind === "video").map((c) => c.start + c.duration));
    if (end <= 0) return setStatus("No video clips on the timeline");
    pushHistory();
    const target =
      (layer && st.clips.find((c) => c.id === layer.id)) ||
      (createdRef.current && st.clips.find((c) => c.id === createdRef.current)) ||
      null;
    if (target) {
      updateClip(target.id, {
        start: 0,
        duration: end,
        inPoint: 0,
        outPoint: end,
        adjustTrackId: undefined,
        name: "Adjustment",
        effects: { ...target.effects, grade: g },
      });
    } else {
      const id = addAdjustmentClip({ grade: g, start: 0, duration: end });
      if (id) createdRef.current = id;
    }
    setStatus("Adjustment now covers the whole timeline and every video track");
  }

  function setScope(trackId: string | undefined) {
    if (!layer) return;
    const tr = trackId ? tracks.find((t) => t.id === trackId) : undefined;
    pushHistory();
    updateClip(layer.id, { adjustTrackId: tr?.id, name: tr ? `Adjust · ${tr.name}` : "Adjustment" });
  }

  /* ---------------- legacy colour values on this clip ---------------- */

  const fx = clip.effects;
  const legacy =
    !isLayer &&
    (Math.abs(fx.brightness || 0) > 0.001 ||
    Math.abs((fx.contrast ?? 1) - 1) > 0.001 ||
    Math.abs((fx.saturation ?? 1) - 1) > 0.001 ||
    Math.abs(fx.temperature || 0) > 0.001 ||
    Math.abs(fx.tint || 0) > 0.001 ||
    (fx.sharpness || 0) > 0.001 ||
    (fx.vignetteAmount || 0) > 0.001);

  const active = gradeIsActive(g);
  const videoTracks = tracks.filter((t) => t.kind === "video");

  /* ---------------- render ---------------- */

  const band = g.hsl.bands[hslBand];
  const bandDef = HSL_BANDS.find((b) => b.id === hslBand)!;
  const hslTracks = useMemo(() => {
    const h = bandDef.hue;
    return {
      hue: `linear-gradient(90deg, ${hueCss(h - 30)}, ${hueCss(h)}, ${hueCss(h + 30)})`,
      sat: `linear-gradient(90deg, hsl(${h} 0% 50%), ${hueCss(h, 95, 50)})`,
      lum: `linear-gradient(90deg, #050506, ${hueCss(h, 80, 50)}, #f4f5f7)`,
    };
  }, [bandDef.hue]);

  const adjustChanged = (Object.keys(ADJUST_DEFAULTS) as (keyof AdjustValues)[]).some(
    (k) => g.adjust[k] !== ADJUST_DEFAULTS[k],
  );

  return (
    <div className={`adj-panel${locked ? " locked" : ""}`}>
      <div className="adj-tabs" role="tablist">
        {SUBTABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`adj-tab${tab === t.id ? " active" : ""}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="adj-toolbar">
        <select
          className="adj-preset-select"
          value=""
          onChange={(e) => e.target.value && applyPreset(e.target.value)}
          title="Apply a saved preset"
        >
          <option value="">{presets.length ? "Apply preset…" : "No presets saved"}</option>
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <span className={`adj-state${active ? " on" : ""}`}>{active ? "Graded" : "Original"}</span>
        <button
          type="button"
          className="btn btn-ghost adj-reset-all"
          disabled={!layer}
          onClick={() => setGrade(defaultGrade(), true)}
          title="Reset every adjustment on this clip"
        >
          <RotateCcw size={12} /> Reset all
        </button>
      </div>

      <div className="adj-layer-row">
        {layer ? (
          <>
            <span className="adj-layer-chip" title="This adjustment is a clip on the FX track. Trim, move or delete it there.">
              <Layers size={12} /> On timeline
            </span>
            {isLayer ? (
              <select
                className="adj-scope-select"
                value={layer.adjustTrackId && tracks.some((t) => t.id === layer.adjustTrackId) ? layer.adjustTrackId : ""}
                onChange={(e) => setScope(e.target.value || undefined)}
                title="Which video this adjustment changes"
              >
                <option value="">All video tracks</option>
                {videoTracks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} only
                  </option>
                ))}
              </select>
            ) : (
              <button
                type="button"
                className="btn btn-ghost adj-mini"
                onClick={() => selectClip(layer.id)}
                title="Select the adjustment clip on the timeline"
              >
                {layer.name} · {layer.duration.toFixed(1)}s
              </button>
            )}
          </>
        ) : (
          <span className="adj-hint m-0">
            Your first change adds an adjustment clip to the timeline above this clip.
          </span>
        )}
      </div>

      <div className="adj-body">
        {tab === "basic" && (
          <>
            {legacy && (
              <div className="adj-note">
                <span>This clip also has colour values from the older Color tab.</span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => {
                    pushHistory();
                    updateSelectedEffects({
                      brightness: 0,
                      contrast: 1,
                      saturation: 1,
                      temperature: 0,
                      tint: 0,
                      sharpness: 0,
                      vignetteAmount: 0,
                    });
                  }}
                >
                  Clear
                </button>
              </div>
            )}

            <Section
              title="Auto adjust"
              enabled={g.auto.enabled}
              onToggle={(v) => (v && !g.auto.params ? runAuto(true) : patch("auto", { enabled: v }, true))}
              onReset={() => patch("auto", { enabled: false, params: null, intensity: 80 }, true)}
              canReset={!!g.auto.params || g.auto.enabled}
              defaultOpen={g.auto.enabled}
            >
              <p className="adj-hint">Balances exposure and contrast from the frame under the playhead.</p>
              <button type="button" className="btn adj-action" onClick={() => runAuto(true)}>
                <Wand2 size={13} /> {g.auto.params ? "Re-analyse frame" : "Analyse frame"}
              </button>
              <GradeSlider
                label="Intensity"
                value={g.auto.intensity}
                min={0}
                max={100}
                defaultValue={80}
                disabled={!g.auto.enabled}
                onBegin={begin}
                onChange={(intensity) => patch("auto", { intensity })}
              />
            </Section>

            <Section
              title="Color correction"
              enabled={g.correction.enabled}
              onToggle={(v) =>
                v && !g.correction.gains ? runCorrection(true) : patch("correction", { enabled: v }, true)
              }
              onReset={() => patch("correction", { enabled: false, gains: null, intensity: 80 }, true)}
              canReset={!!g.correction.gains || g.correction.enabled}
              defaultOpen={g.correction.enabled}
            >
              <p className="adj-hint">Removes a colour cast (white balance) using the current frame.</p>
              <button type="button" className="btn adj-action" onClick={() => runCorrection(true)}>
                <Wand2 size={13} /> {g.correction.gains ? "Re-analyse frame" : "Analyse frame"}
              </button>
              <GradeSlider
                label="Intensity"
                value={g.correction.intensity}
                min={0}
                max={100}
                defaultValue={80}
                disabled={!g.correction.enabled}
                onBegin={begin}
                onChange={(intensity) => patch("correction", { intensity })}
              />
            </Section>

            <Section
              title="Color match"
              enabled={g.match.enabled}
              onToggle={(v) => {
                if (v && !g.match.gain) {
                  setStatus("Pick a reference frame or image first");
                  return;
                }
                patch("match", { enabled: v }, true);
              }}
              onReset={() =>
                patch(
                  "match",
                  { enabled: false, gain: null, offset: null, ref: undefined, thumb: undefined, label: undefined, intensity: 80 },
                  true,
                )
              }
              canReset={!!g.match.thumb || g.match.enabled}
              defaultOpen={g.match.enabled}
            >
              <p className="adj-hint">Select a frame or import an image to copy its colours.</p>
              <div className="adj-match">
                <div className="adj-match-thumb" title={g.match.label || "No reference"}>
                  {g.match.thumb ? <img src={g.match.thumb} alt="" /> : <Plus size={22} strokeWidth={1.5} />}
                </div>
                <div className="adj-match-actions">
                  <button type="button" className="btn adj-action" onClick={captureReferenceAtPlayhead}>
                    <Crosshair size={13} /> Frame at playhead
                  </button>
                  <button
                    type="button"
                    className="btn adj-action"
                    disabled={busy === "match"}
                    onClick={() => void importReferenceImage()}
                  >
                    <ImagePlus size={13} /> Import image…
                  </button>
                  {g.match.ref && (
                    <button type="button" className="btn btn-ghost adj-action" onClick={rematch}>
                      Re-match this clip
                    </button>
                  )}
                </div>
              </div>
              {g.match.label && <div className="adj-sub truncate">Reference: {g.match.label}</div>}
              <GradeSlider
                label="Intensity"
                value={g.match.intensity}
                min={0}
                max={100}
                defaultValue={80}
                disabled={!g.match.enabled}
                onBegin={begin}
                onChange={(intensity) => patch("match", { intensity })}
              />
            </Section>

            <Section
              title="LUT"
              enabled={g.lut.enabled}
              onToggle={(v) => patch("lut", { enabled: v }, true)}
              onReset={() =>
                patch("lut", { enabled: false, id: "none", path: undefined, name: undefined, intensity: 100, protectSkin: false }, true)
              }
              canReset={g.lut.id !== "none" || g.lut.enabled}
              defaultOpen={g.lut.enabled || g.lut.id !== "none"}
            >
              <div className="adj-field">
                <span>Name</span>
                <select
                  value={g.lut.id === "file" ? `file` : g.lut.id}
                  disabled={busy === "lut"}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === "__import") {
                      void importCube();
                      return;
                    }
                    if (v === "file") return;
                    patch("lut", { enabled: v !== "none", id: v }, true);
                  }}
                >
                  <option value="none">None</option>
                  <optgroup label="Built-in">
                    {BUILTIN_LUTS.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.label}
                      </option>
                    ))}
                  </optgroup>
                  {g.lut.id === "file" && g.lut.path && (
                    <optgroup label="Imported">
                      <option value="file">{g.lut.name || "Custom LUT"}</option>
                    </optgroup>
                  )}
                  <option value="__import">Import .cube file…</option>
                </select>
              </div>
              <GradeSlider
                label="Intensity"
                value={g.lut.intensity}
                min={0}
                max={100}
                defaultValue={100}
                disabled={!g.lut.enabled || g.lut.id === "none"}
                onBegin={begin}
                onChange={(intensity) => patch("lut", { intensity })}
              />
              <label className="adj-toggle-row">
                <span>
                  Protect skin tone
                  <small>Turn it on to make skin tones more natural.</small>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={g.lut.protectSkin}
                  className={`switch${g.lut.protectSkin ? " on" : ""}`}
                  disabled={!g.lut.enabled || g.lut.id === "none"}
                  onClick={() => patch("lut", { protectSkin: !g.lut.protectSkin }, true)}
                >
                  <span />
                </button>
              </label>
            </Section>

            <Section
              title="Adjust"
              enabled={g.adjust.enabled}
              onToggle={(v) => patch("adjust", { enabled: v }, true)}
              onReset={() => {
                patch("adjust", { ...ADJUST_DEFAULTS, enabled: true }, true);
              }}
              canReset={adjustChanged}
            >
              {ADJUST_GROUPS.map((grp) => (
                <div key={grp.title} className="adj-group">
                  <div className="adj-group-title">{grp.title}</div>
                  {grp.items.map((it) => (
                    <GradeSlider
                      key={it.key}
                      label={it.label}
                      value={g.adjust[it.key]}
                      min={it.min}
                      max={it.max}
                      track={it.track}
                      onBegin={begin}
                      onChange={(v) => patch("adjust", { enabled: true, [it.key]: v } as Partial<ColorGrade["adjust"]>)}
                    />
                  ))}
                  {grp.title === "Effects" && !isLayer && (
                    <GradeSlider
                      label="Blur"
                      value={fx.softBlur ?? 0}
                      min={0}
                      max={12}
                      step={0.1}
                      suffix="px"
                      onBegin={begin}
                      onChange={(softBlur) => updateSelectedEffects({ softBlur })}
                    />
                  )}
                </div>
              ))}
            </Section>
          </>
        )}

        {tab === "hsl" && (
          <section className={`adj-section${g.hsl.enabled ? "" : " off"}`}>
            <div className="adj-section-head">
              <input
                type="checkbox"
                checked={g.hsl.enabled}
                onChange={(e) => patch("hsl", { enabled: e.target.checked }, true)}
                aria-label="Enable HSL"
              />
              <span className="adj-section-title static">HSL</span>
              <button
                type="button"
                className="icon-btn-sm ml-auto"
                title="Reset all colours"
                onClick={() => patch("hsl", { bands: defaultGrade().hsl.bands }, true)}
              >
                <RotateCcw size={13} />
              </button>
            </div>
            <div className="adj-section-body">
              <div className="hsl-swatches" role="radiogroup" aria-label="Colour range">
                {HSL_BANDS.map((b) => {
                  const v = g.hsl.bands[b.id];
                  const changed = v.h || v.s || v.l;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      role="radio"
                      aria-checked={hslBand === b.id}
                      title={b.label}
                      className={`hsl-swatch${hslBand === b.id ? " active" : ""}${changed ? " changed" : ""}`}
                      style={{ background: b.swatch }}
                      onClick={() => setHslBand(b.id)}
                    />
                  );
                })}
              </div>
              <div className="adj-group-title flex items-center justify-between">
                <span>{bandDef.label}</span>
                <button
                  type="button"
                  className="btn btn-ghost adj-mini"
                  disabled={!band.h && !band.s && !band.l}
                  onClick={() =>
                    patch("hsl", { enabled: true, bands: { ...g.hsl.bands, [hslBand]: { h: 0, s: 0, l: 0 } } }, true)
                  }
                >
                  Reset {bandDef.label.toLowerCase()}
                </button>
              </div>
              {(
                [
                  ["h", "Hue", hslTracks.hue],
                  ["s", "Saturation", hslTracks.sat],
                  ["l", "Lightness", hslTracks.lum],
                ] as const
              ).map(([k, label, track]) => (
                <GradeSlider
                  key={k}
                  label={label}
                  value={band[k]}
                  min={-100}
                  max={100}
                  track={track}
                  onBegin={begin}
                  onChange={(v) =>
                    patch("hsl", {
                      enabled: true,
                      bands: { ...g.hsl.bands, [hslBand]: { ...band, [k]: v } },
                    })
                  }
                />
              ))}
            </div>
          </section>
        )}

        {tab === "curves" && (
          <section className={`adj-section${g.curves.enabled ? "" : " off"}`}>
            <div className="adj-section-head">
              <input
                type="checkbox"
                checked={g.curves.enabled}
                onChange={(e) => patch("curves", { enabled: e.target.checked }, true)}
                aria-label="Enable curves"
              />
              <span className="adj-section-title static">Curves</span>
              <button
                type="button"
                className="icon-btn-sm ml-auto"
                title="Reset all curves"
                onClick={() => {
                  const d = defaultGrade().curves;
                  patch("curves", { master: d.master, red: d.red, green: d.green, blue: d.blue }, true);
                }}
              >
                <RotateCcw size={13} />
              </button>
            </div>
            <div className="adj-section-body">
              <div className="curve-channels">
                {(
                  [
                    ["master", "Luma"],
                    ["red", "Red"],
                    ["green", "Green"],
                    ["blue", "Blue"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`curve-ch${curveCh === id ? " active" : ""}`}
                    onClick={() => setCurveCh(id)}
                  >
                    <span className="curve-ch-dot" style={{ background: CHANNEL_COLOR[id] }} />
                    {label}
                  </button>
                ))}
              </div>
              <div className="curve-box">
                <CurveEditor
                  channel={curveCh}
                  curves={g.curves}
                  disabled={locked}
                  onBegin={begin}
                  onChange={(pts: CurvePoint[]) => patch("curves", { enabled: true, [curveCh]: pts } as Partial<ColorGrade["curves"]>)}
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <p className="adj-hint m-0">Click to add a point, drag to move, double-click to remove.</p>
                <button
                  type="button"
                  className="btn btn-ghost adj-mini shrink-0"
                  onClick={() => patch("curves", { [curveCh]: defaultGrade().curves[curveCh] } as Partial<ColorGrade["curves"]>, true)}
                >
                  <Trash2 size={12} /> Reset curve
                </button>
              </div>
            </div>
          </section>
        )}

        {tab === "wheels" && (
          <section className={`adj-section${g.wheels.enabled ? "" : " off"}`}>
            <div className="adj-section-head">
              <input
                type="checkbox"
                checked={g.wheels.enabled}
                onChange={(e) => patch("wheels", { enabled: e.target.checked }, true)}
                aria-label="Enable colour wheels"
              />
              <span className="adj-section-title static">Color wheel</span>
              <button
                type="button"
                className="icon-btn-sm ml-auto"
                title="Reset all wheels"
                onClick={() => {
                  const d = defaultGrade().wheels;
                  patch("wheels", { lift: d.lift, gamma: d.gamma, gain: d.gain, offset: d.offset }, true);
                }}
              >
                <RotateCcw size={13} />
              </button>
            </div>
            <div className="adj-section-body">
              <div className="cwheel-grid">
                {WHEELS.map((w) => (
                  <ColorWheel
                    key={w.id}
                    title={w.title}
                    hint={w.hint}
                    value={g.wheels[w.id]}
                    disabled={locked}
                    onBegin={begin}
                    onChange={(v) => patch("wheels", { enabled: true, [w.id]: v } as Partial<ColorGrade["wheels"]>)}
                  />
                ))}
              </div>
              <p className="adj-hint">Drag a puck towards a colour to tint that tone range. Double-click a wheel to centre it.</p>
            </div>
          </section>
        )}

        {tab === "mask" && (
          <section className="adj-section">
            <div className="adj-section-head">
              <span className="adj-section-title static">Mask</span>
              <button
                type="button"
                className="icon-btn-sm ml-auto"
                title="Reset mask"
                disabled={g.mask.shape === "none"}
                onClick={() => patch("mask", defaultGrade().mask, true)}
              >
                <RotateCcw size={13} />
              </button>
            </div>
            <div className="adj-section-body">
              <p className="adj-hint">
                Limits every adjustment on this clip to an area. Drag the handles on the preview to move or rotate it.
              </p>
              <div className="mask-shapes">
                {MASK_SHAPES.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`mask-shape-card${g.mask.shape === s.id ? " active" : ""}`}
                    onClick={() => patch("mask", { shape: s.id }, true)}
                  >
                    {s.icon}
                    <span>{s.label}</span>
                  </button>
                ))}
              </div>
              {g.mask.shape !== "none" && (
                <>
                  <GradeSlider
                    label="Position X"
                    value={Math.round(g.mask.x * 100)}
                    min={0}
                    max={100}
                    defaultValue={50}
                    suffix="%"
                    onBegin={begin}
                    onChange={(v) => patch("mask", { x: v / 100 })}
                  />
                  <GradeSlider
                    label="Position Y"
                    value={Math.round(g.mask.y * 100)}
                    min={0}
                    max={100}
                    defaultValue={50}
                    suffix="%"
                    onBegin={begin}
                    onChange={(v) => patch("mask", { y: v / 100 })}
                  />
                  <GradeSlider
                    label="Rotation"
                    value={Math.round(g.mask.rotation)}
                    min={-180}
                    max={180}
                    suffix="°"
                    onBegin={begin}
                    onChange={(rotation) => patch("mask", { rotation })}
                  />
                  {(g.mask.shape === "circle" || g.mask.shape === "rectangle") && (
                    <GradeSlider
                      label="Width"
                      value={Math.round(g.mask.w * 100)}
                      min={2}
                      max={200}
                      defaultValue={50}
                      suffix="%"
                      onBegin={begin}
                      onChange={(v) => patch("mask", { w: v / 100 })}
                    />
                  )}
                  {g.mask.shape !== "linear" && (
                    <GradeSlider
                      label={g.mask.shape === "mirror" ? "Band size" : "Height"}
                      value={Math.round(g.mask.h * 100)}
                      min={2}
                      max={200}
                      defaultValue={50}
                      suffix="%"
                      onBegin={begin}
                      onChange={(v) => patch("mask", { h: v / 100 })}
                    />
                  )}
                  <GradeSlider
                    label="Feather"
                    value={g.mask.feather}
                    min={0}
                    max={100}
                    defaultValue={20}
                    onBegin={begin}
                    onChange={(feather) => patch("mask", { feather })}
                  />
                  <label className="adj-toggle-row">
                    <span>
                      Invert
                      <small>Apply the adjustments outside the mask instead.</small>
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={g.mask.invert}
                      className={`switch${g.mask.invert ? " on" : ""}`}
                      onClick={() => patch("mask", { invert: !g.mask.invert }, true)}
                    >
                      <span />
                    </button>
                  </label>
                  <button
                    type="button"
                    className="btn adj-action w-full justify-center"
                    onClick={() => patch("mask", { x: 0.5, y: 0.5, rotation: 0 }, true)}
                  >
                    <Crosshair size={13} /> Centre mask
                  </button>
                </>
              )}
            </div>
          </section>
        )}
      </div>

      <div className="adj-footer">
        {savingPreset ? (
          <form
            className="adj-preset-form"
            onSubmit={(e) => {
              e.preventDefault();
              savePreset();
            }}
          >
            <input
              autoFocus
              className="adj-preset-input"
              placeholder="Preset name"
              value={presetName}
              maxLength={40}
              onChange={(e) => setPresetName(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && setSavingPreset(false)}
            />
            <button type="submit" className="btn btn-accent" disabled={!presetName.trim()}>
              Save
            </button>
            <button type="button" className="btn" onClick={() => setSavingPreset(false)}>
              Cancel
            </button>
          </form>
        ) : (
          <>
            {presets.length > 0 && (
              <select
                className="adj-preset-manage"
                value=""
                title="Delete a saved preset"
                onChange={(e) => e.target.value && deletePreset(e.target.value)}
              >
                <option value="">Delete preset…</option>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className="btn btn-accent" onClick={() => setSavingPreset(true)}>
              Save as preset
            </button>
            <button type="button" className="btn" onClick={applyToAll} title="Copy this adjustment to every other video clip">
              Apply to all
            </button>
          </>
        )}
      </div>
    </div>
  );
}
