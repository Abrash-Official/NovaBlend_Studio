import { ReactNode, useState } from "react";
import { useEditorStore } from "../store/editorStore";
import {
  DEFAULT_TEXT,
  EFFECT_PRESETS,
  EFFECT_TUNE_DEFAULTS,
  effectsForLook,
  lookTuneAt,
  isFxClip,
  isTextClip,
  TEXT_FONTS,
  TextAlign,
  TextStyle,
} from "../types/editor";
import { AudioInspector } from "./AudioInspector";
import { ClipInspector } from "./ClipInspector";
import { AdjustPanel } from "./adjust/AdjustPanel";
import { isAdjustClip } from "../lib/adjustLayers";
import { IconText, IconTrash } from "./Icons";
import { NumberSlider as SliderRow } from "./ui/NumberSlider";

type TextSectionId =
  | "content"
  | "font"
  | "color"
  | "shadow"
  | "position"
  | "timing";

function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const hex = value.startsWith("#") ? value.slice(0, 7) : "#ffffff";
  return (
    <div className="mb-3 flex items-center justify-between gap-2">
      <span className="text-xs text-[var(--muted)]">{label}</span>
      <div className="flex items-center gap-2">
        <input
          type="color"
          value={hex}
          onChange={(e) => onChange(e.target.value)}
          className="h-7 w-9 cursor-pointer border border-[var(--line)] bg-transparent p-0"
          style={{ borderRadius: "var(--radius)" }}
        />
        <input
          className="btn w-[88px] px-1 font-[var(--font-mono)] text-[11px]"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    </div>
  );
}

function TextSection({
  id,
  title,
  hint,
  open,
  onToggle,
  children,
}: {
  id: TextSectionId;
  title: string;
  hint: string;
  open: boolean;
  onToggle: (id: TextSectionId) => void;
  children: ReactNode;
}) {
  return (
    <div className={`prop-section${open ? " open" : ""}`}>
      <button
        type="button"
        className="prop-section-head"
        onClick={() => onToggle(id)}
        aria-expanded={open}
      >
        <div className="min-w-0 flex-1 text-left">
          <div className="prop-section-title">{title}</div>
          <div className="prop-section-hint">{hint}</div>
        </div>
        <span className="prop-section-chevron" aria-hidden>
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && <div className="prop-section-body">{children}</div>}
    </div>
  );
}

function TextPropertiesPanel({
  clipName,
  duration,
  text,
  locked,
  updateSelectedText,
  trimSelected,
  addTextClip,
  removeSelectedClip,
}: {
  clipName: string;
  duration: number;
  text: TextStyle;
  locked: boolean;
  updateSelectedText: (patch: Partial<TextStyle>) => void;
  trimSelected: (edge: "in" | "out", delta: number) => void;
  addTextClip: () => void;
  removeSelectedClip: () => void;
}) {
  // Only one section open at a time — keeps the panel calm
  const [openSection, setOpenSection] = useState<TextSectionId>("content");

  function toggle(id: TextSectionId) {
    setOpenSection(id);
  }

  function patchText(p: Partial<TextStyle>) {
    if (locked) return;
    updateSelectedText(p);
  }

  const fontHint = `${text.fontFamily} · ${Math.round(text.fontSize)}px${text.bold ? " · Bold" : ""}${text.italic ? " · Italic" : ""}`;
  const colorHint = `Fill · stroke ${text.strokeWidth > 0 ? "on" : "off"}`;
  const shadowHint =
    text.backgroundOpacity > 0.01
      ? "Shadow + highlight box"
      : text.shadowBlur > 0
        ? "Shadow on"
        : "Shadow / highlight";
  const posHint = `Pos ${(text.x * 100).toFixed(0)}%,${(text.y * 100).toFixed(0)}% · ${text.rotation}°`;

  return (
    <aside className="panel flex h-full flex-col overflow-hidden">
      <div className="panel-header gap-2">
        <IconText size={14} className="shrink-0 text-[var(--muted)]" />
        <div className="min-w-0 flex-1 overflow-hidden leading-tight">
          <div className="panel-title truncate">Text Properties</div>
          <div className="truncate text-[11px] text-[var(--muted)]" title={clipName}>
            {clipName}
          </div>
        </div>
        <button
          type="button"
          className="btn btn-icon btn-danger h-7 w-7 shrink-0 p-0"
          title={locked ? "Unlock track to delete" : "Delete text clip (Del)"}
          disabled={locked}
          onClick={() => removeSelectedClip()}
        >
          <IconTrash size={13} />
        </button>
      </div>

      <div className={`flex-1 overflow-auto p-2 ${locked ? "pointer-events-none opacity-55" : ""}`}>
        {locked && (
          <p className="prop-guide mb-2 px-1 text-[var(--warn)]">
            Track locked — unlock T1 on the timeline to edit.
          </p>
        )}
        <p className="prop-guide mb-2 px-1">
          Open one section at a time. Drag text on the preview to place it.
        </p>

        <TextSection
          id="content"
          title="1 · Content"
          hint="What the text says · emoji"
          open={openSection === "content"}
          onToggle={toggle}
        >
          <textarea
            className="btn mb-2 min-h-[72px] w-full resize-y text-left"
            value={text.content}
            onChange={(e) => patchText({ content: e.target.value })}
            placeholder="Type your text…"
          />
          <div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--muted)]">
            Quick emoji
          </div>
          <div className="flex flex-wrap gap-1">
            {["🔥", "✨", "❤️", "😂", "🎉", "⭐", "👏", "💯"].map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="btn px-2 text-sm"
                title="Insert emoji"
                onClick={() =>
                  patchText({ content: `${text.content}${emoji}` })
                }
              >
                {emoji}
              </button>
            ))}
          </div>
        </TextSection>

        <TextSection
          id="font"
          title="2 · Font & style"
          hint={fontHint}
          open={openSection === "font"}
          onToggle={toggle}
        >
          <div className="field-label">Font family</div>
          <select
            className="btn mb-3 w-full"
            value={text.fontFamily}
            onChange={(e) => patchText({ fontFamily: e.target.value })}
          >
            {TEXT_FONTS.map((f) => (
              <option key={f} value={f} style={{ fontFamily: f }}>
                {f}
              </option>
            ))}
          </select>

          <SliderRow
            label="Size"
            min={12}
            max={220}
            step={1}
            value={text.fontSize}
            onChange={(fontSize) => patchText({ fontSize })}
          />

          <div className="mb-3 grid grid-cols-2 gap-2">
            <button
              type="button"
              className={`btn ${text.bold ? "btn-accent" : ""}`}
              onClick={() => patchText({ bold: !text.bold })}
            >
              Bold
            </button>
            <button
              type="button"
              className={`btn italic ${text.italic ? "btn-accent" : ""}`}
              onClick={() => patchText({ italic: !text.italic })}
            >
              Italic
            </button>
          </div>

          <div className="field-label">Align</div>
          <div className="mb-3 flex gap-1">
            {(["left", "center", "right"] as TextAlign[]).map((a) => (
              <button
                key={a}
                type="button"
                className={`btn flex-1 ${text.align === a ? "btn-accent" : ""}`}
                onClick={() => patchText({ align: a })}
              >
                {a}
              </button>
            ))}
          </div>

          <SliderRow
            label="Letter spacing"
            min={-4}
            max={40}
            step={0.5}
            value={text.letterSpacing}
            onChange={(letterSpacing) => patchText({ letterSpacing })}
          />
          <SliderRow
            label="Line height"
            min={0.8}
            max={2.5}
            step={0.05}
            value={text.lineHeight}
            onChange={(lineHeight) => patchText({ lineHeight })}
          />
        </TextSection>

        <TextSection
          id="color"
          title="3 · Color & outline"
          hint={colorHint}
          open={openSection === "color"}
          onToggle={toggle}
        >
          <ColorRow
            label="Fill color"
            value={text.color}
            onChange={(color) => patchText({ color })}
          />
          <ColorRow
            label="Outline color"
            value={text.strokeColor}
            onChange={(strokeColor) => patchText({ strokeColor })}
          />
          <SliderRow
            label="Outline width"
            min={0}
            max={24}
            step={0.5}
            value={text.strokeWidth}
            onChange={(strokeWidth) => patchText({ strokeWidth })}
          />
        </TextSection>

        <TextSection
          id="shadow"
          title="4 · Shadow & highlight"
          hint={shadowHint}
          open={openSection === "shadow"}
          onToggle={toggle}
        >
          <div className="field-label">Drop shadow</div>
          <ColorRow
            label="Shadow color"
            value={text.shadowColor.startsWith("#") ? text.shadowColor : "#000000"}
            onChange={(shadowColor) => patchText({ shadowColor })}
          />
          <SliderRow
            label="Blur"
            min={0}
            max={40}
            step={1}
            value={text.shadowBlur}
            onChange={(shadowBlur) => patchText({ shadowBlur })}
          />
          <SliderRow
            label="Offset X"
            min={-30}
            max={30}
            step={1}
            value={text.shadowOffsetX}
            onChange={(shadowOffsetX) => patchText({ shadowOffsetX })}
          />
          <SliderRow
            label="Offset Y"
            min={-30}
            max={30}
            step={1}
            value={text.shadowOffsetY}
            onChange={(shadowOffsetY) => patchText({ shadowOffsetY })}
          />

          <div className="field-label mt-1">Highlight box</div>
          <p className="mb-2 text-[11px] text-[var(--muted)]">
            Soft background behind the text — raise opacity to show it.
          </p>
          <ColorRow
            label="Box color"
            value={text.backgroundColor}
            onChange={(backgroundColor) => patchText({ backgroundColor })}
          />
          <SliderRow
            label="Box opacity"
            min={0}
            max={1}
            step={0.01}
            value={text.backgroundOpacity}
            onChange={(backgroundOpacity) =>
              patchText({ backgroundOpacity })
            }
          />
        </TextSection>

        <TextSection
          id="position"
          title="5 · Position & look"
          hint={posHint}
          open={openSection === "position"}
          onToggle={toggle}
        >
          <p className="mb-2 text-[11px] text-[var(--muted)]">
            Tip: drag on the preview for placement; use the top handle to rotate.
          </p>
          <SliderRow
            label="Position X"
            min={0}
            max={1}
            step={0.01}
            value={text.x}
            onChange={(x) => patchText({ x })}
          />
          <SliderRow
            label="Position Y"
            min={0}
            max={1}
            step={0.01}
            value={text.y}
            onChange={(y) => patchText({ y })}
          />
          <SliderRow
            label="Rotation"
            min={-180}
            max={180}
            step={1}
            value={text.rotation}
            onChange={(rotation) => patchText({ rotation })}
          />
          <SliderRow
            label="Opacity"
            min={0}
            max={1}
            step={0.01}
            value={text.opacity}
            onChange={(opacity) => patchText({ opacity })}
          />
        </TextSection>

        <TextSection
          id="timing"
          title="6 · Timing"
          hint={`${duration.toFixed(1)}s on timeline`}
          open={openSection === "timing"}
          onToggle={toggle}
        >
          <div className="mb-3 flex gap-2">
            <button className="btn flex-1" onClick={() => trimSelected("in", 0.1)}>
              In +0.1
            </button>
            <button className="btn flex-1" onClick={() => trimSelected("in", -0.1)}>
              In −0.1
            </button>
          </div>
          <div className="mb-2 flex gap-2">
            <button className="btn flex-1" onClick={() => trimSelected("out", 0.1)}>
              Out +0.1
            </button>
            <button className="btn flex-1" onClick={() => trimSelected("out", -0.1)}>
              Out −0.1
            </button>
          </div>
          <div className="text-[11px] text-[var(--muted)]">
            Or drag clip edges on the timeline.
          </div>
        </TextSection>

        <button
          className="btn btn-icon btn-text-tool mt-2 w-full justify-center"
          onClick={() => addTextClip()}
        >
          <IconText size={14} />
          Add Another Text
        </button>
      </div>
    </aside>
  );
}

export function PropertiesPanel() {
  const selectedClipId = useEditorStore((s) => s.selectedClipId);
  const clips = useEditorStore((s) => s.clips);
  const updateSelectedEffects = useEditorStore((s) => s.updateSelectedEffects);
  const updateSelectedText = useEditorStore((s) => s.updateSelectedText);
  const updateClip = useEditorStore((s) => s.updateClip);
  const trimSelected = useEditorStore((s) => s.trimSelected);
  const addTextClip = useEditorStore((s) => s.addTextClip);
  const removeSelectedClip = useEditorStore((s) => s.removeSelectedClip);
  const tracks = useEditorStore((s) => s.tracks);

  const clip = clips.find((c) => c.id === selectedClipId);
  const fx = clip?.effects;

  if (!clip || !fx) {
    return (
      <aside className="panel flex h-full flex-col overflow-hidden">
        <div className="panel-header">
          <span className="panel-title">Properties</span>
        </div>
        <div className="flex flex-1 flex-col gap-3 p-4">
          <div className="text-sm text-[var(--muted)]">
            Select a clip on the timeline, or add text to style titles on the preview.
          </div>
          <button className="btn btn-icon btn-text-tool w-full justify-center" onClick={() => addTextClip()}>
            <IconText size={14} />
            Add Text Overlay
          </button>
        </div>
      </aside>
    );
  }

  if (isTextClip(clip)) {
    return (
      <TextPropertiesPanel
        clipName={clip.name}
        duration={clip.duration}
        text={clip.text || DEFAULT_TEXT()}
        locked={!!tracks.find((t) => t.index === clip.trackIndex)?.locked}
        updateSelectedText={updateSelectedText}
        trimSelected={trimSelected}
        addTextClip={addTextClip}
        removeSelectedClip={removeSelectedClip}
      />
    );
  }

  if (clip.trackKind === "audio") {
    return (
      <AudioInspector
        clip={clip}
        locked={!!tracks.find((t) => t.index === clip.trackIndex)?.locked}
      />
    );
  }

  if (isAdjustClip(clip)) {
    const locked = !!tracks.find((t) => t.index === clip.trackIndex)?.locked;
    return (
      <aside className="panel flex h-full flex-col overflow-hidden">
        <div className="panel-header gap-2">
          <div className="min-w-0 flex-1">
            <div className="panel-title truncate">Adjustment</div>
            <div className="truncate text-[11px] text-[var(--muted)]">
              {clip.start.toFixed(2)}s – {(clip.start + clip.duration).toFixed(2)}s · drag its ends on the timeline
            </div>
          </div>
          <button
            type="button"
            className="btn btn-icon btn-danger h-7 w-7 shrink-0 p-0"
            title={locked ? "Unlock track to delete" : "Delete adjustment, back to the original video (Del)"}
            disabled={locked}
            onClick={() => removeSelectedClip()}
          >
            <IconTrash size={13} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <AdjustPanel clip={clip} locked={locked} />
        </div>
      </aside>
    );
  }

  if (isFxClip(clip) && fx.effect === "mask") {
    return (
      <ClipInspector
        clip={clip}
        locked={!!tracks.find((t) => t.index === clip.trackIndex)?.locked}
      />
    );
  }

  if (isFxClip(clip)) {
    const tune = EFFECT_TUNE_DEFAULTS[fx.effect] || EFFECT_TUNE_DEFAULTS.none;
    const locked = !!tracks.find((t) => t.index === clip.trackIndex)?.locked;

    return (
      <aside className="panel flex h-full flex-col overflow-hidden">
        <div className="panel-header">
          <span className="panel-title">FX Layer</span>
        </div>
        <div
          className={`flex-1 space-y-3 overflow-auto p-3 ${locked ? "pointer-events-none opacity-55" : ""}`}
        >
          <div className="truncate text-sm font-medium">{clip.name}</div>
          {locked ? (
            <div className="text-[11px] text-[var(--warn)]">
              Track locked — unlock F1 to edit values.
            </div>
          ) : (
            <div className="text-[11px] text-[var(--muted)]">
              Tune the math behind this look. Changes update the preview live.
            </div>
          )}

          <div className="field-label">Look</div>
          <select
            className="btn w-full"
            value={fx.effect}
            disabled={locked}
            onChange={(e) => {
              const id = e.target.value;
              const label =
                EFFECT_PRESETS.find((p) => p.id === id)?.label || id;
              updateClip(clip.id, {
                name: label,
                effects: effectsForLook(id),
              });
            }}
          >
            {EFFECT_PRESETS.filter((p) => p.id !== "none").map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>

          <div className="rounded border border-[var(--line)] bg-[var(--bg-2)] p-2 text-[10px] text-[var(--muted)]">
            Look baseline · B {tune.brightness.toFixed(2)} · C {tune.contrast.toFixed(2)} · S{" "}
            {tune.saturation.toFixed(2)} · Sharp {tune.sharpness.toFixed(2)}
          </div>

          <SliderRow
            label="Intensity"
            min={0}
            max={150}
            step={1}
            suffix="%"
            defaultValue={100}
            value={Math.round((fx.lookIntensity ?? 1) * 100)}
            onChange={(v) => {
              const k = v / 100;
              // Scales the whole look: its signature part and its slider values.
              updateSelectedEffects({ ...lookTuneAt(fx.effect, k), lookIntensity: k });
            }}
          />
          <div className="text-[10px] text-[var(--muted)]">
            0% = no change · 100% = the look as designed · up to 150% for a stronger look.
          </div>

          <div className="field-label">Filter Adjustment</div>
          <SliderRow
            label="Brightness"
            min={-0.5}
            max={0.5}
            step={0.01}
            value={fx.brightness}
            onChange={(brightness) => updateSelectedEffects({ brightness })}
          />
          <SliderRow
            label="Contrast"
            min={0.4}
            max={2.2}
            step={0.01}
            value={fx.contrast}
            onChange={(contrast) => updateSelectedEffects({ contrast })}
          />
          <SliderRow
            label="Saturation"
            min={0}
            max={2.5}
            step={0.01}
            value={fx.saturation}
            onChange={(saturation) => updateSelectedEffects({ saturation })}
          />
          <SliderRow
            label="Sharpness"
            min={0}
            max={2}
            step={0.01}
            value={fx.sharpness ?? 0}
            onChange={(sharpness) => updateSelectedEffects({ sharpness })}
          />
          <SliderRow
            label="Temperature"
            min={-1}
            max={1}
            step={0.01}
            value={fx.temperature ?? 0}
            onChange={(temperature) => updateSelectedEffects({ temperature })}
          />
          <SliderRow
            label="Tint"
            min={-1}
            max={1}
            step={0.01}
            value={fx.tint ?? 0}
            onChange={(tint) => updateSelectedEffects({ tint })}
          />
          <SliderRow
            label="Vignette"
            min={0}
            max={1}
            step={0.01}
            value={fx.vignetteAmount ?? 0}
            onChange={(vignetteAmount) => updateSelectedEffects({ vignetteAmount })}
          />

          <button
            type="button"
            className="btn w-full"
            disabled={locked}
            onClick={() => {
              updateClip(clip.id, {
                effects: effectsForLook(fx.effect),
              });
            }}
          >
            Reset to look defaults
          </button>

          <div className="field-label">Duration {clip.duration.toFixed(2)}s</div>
          <div className="flex flex-wrap gap-1">
            <button className="btn" onClick={() => trimSelected("in", -0.1)}>
              In −0.1
            </button>
            <button className="btn" onClick={() => trimSelected("in", 0.1)}>
              In +0.1
            </button>
            <button className="btn" onClick={() => trimSelected("out", -0.1)}>
              Out −0.1
            </button>
            <button className="btn" onClick={() => trimSelected("out", 0.1)}>
              Out +0.1
            </button>
          </div>
          <button className="btn btn-danger w-full" onClick={removeSelectedClip}>
            Remove FX
          </button>
        </div>
      </aside>
    );
  }

  return (
    <ClipInspector
      clip={clip}
      locked={!!tracks.find((t) => t.index === clip.trackIndex)?.locked}
    />
  );
}
