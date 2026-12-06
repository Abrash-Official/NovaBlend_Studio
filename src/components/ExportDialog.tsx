import { save } from "@tauri-apps/plugin-dialog";
import { gradeSpansFor, isAdjustClip, type GradeSpan } from "../lib/adjustLayers";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { IconClose } from "./Icons";
import { useEditorStore } from "../store/editorStore";
import { AspectRatioId, ExportFps } from "../types/editor";
import { cancelExport, exportTimeline } from "../lib/api";

type ResPreset = "720" | "1080" | "2k" | "4k" | "custom";

function formatEta(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "…";
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.ceil(seconds % 60);
  return `${m}m ${s}s`;
}

function sizeFromPreset(aspect: AspectRatioId, preset: ResPreset): { width: number; height: number } {
  const [aw, ah] = aspect.split(":").map(Number);
  const long =
    preset === "720" ? 1280 : preset === "1080" ? 1920 : preset === "2k" ? 2560 : 3840;
  if (aw >= ah) {
    return {
      width: long,
      height: Math.max(16, Math.round((long * ah) / aw / 2) * 2),
    };
  }
  return {
    width: Math.max(16, Math.round((long * aw) / ah / 2) * 2),
    height: long,
  };
}

export function ExportDialog() {
  const {
    showExportDialog,
    setShowExportDialog,
    clips,
    tracks,
    aspect,
    fps,
    setFps,
    projectWidth,
    projectHeight,
    setProjectSize,
    backgroundBlur,
    projectName,
    exporting,
    setExporting,
    exportPercent,
    exportEtaSeconds,
    exportMessage,
    setExportProgress,
    setStatus,
  } = useEditorStore();

  const [resPreset, setResPreset] = useState<ResPreset>("1080");
  const [customW, setCustomW] = useState(projectWidth);
  const [customH, setCustomH] = useState(projectHeight);
  const [localFps, setLocalFps] = useState<ExportFps>((fps as ExportFps) || 30);

  useEffect(() => {
    if (!showExportDialog) return;
    setLocalFps((fps as ExportFps) || 30);
    setCustomW(projectWidth);
    setCustomH(projectHeight);
  }, [showExportDialog, fps, projectWidth, projectHeight]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<{ percent: number; etaSeconds: number; message: string }>(
      "export-progress",
      (event) => {
        // A smooth preview copy (lib/previewCopy) uses the export pipeline too.
        if (!useEditorStore.getState().exporting) {
          if (event.payload.percent < 100) {
            setStatus(`Making smooth preview copy… ${Math.round(event.payload.percent)}%`);
          }
          return;
        }
        setExportProgress(
          event.payload.percent,
          event.payload.etaSeconds,
          event.payload.message,
        );
        setStatus(`Export: ${event.payload.message}`);
      },
    ).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, [setExportProgress, setStatus]);

  const previewSize = useMemo(() => {
    if (resPreset === "custom") {
      return {
        width: Math.max(16, Math.round(customW / 2) * 2),
        height: Math.max(16, Math.round(customH / 2) * 2),
      };
    }
    return sizeFromPreset(aspect, resPreset);
  }, [aspect, resPreset, customW, customH]);

  if (!showExportDialog) return null;

  async function startExport() {
    if (!clips.length) {
      setStatus("Add clips to the timeline before exporting");
      return;
    }
    const outputPath = await save({
      filters: [{ name: "MP4 Video", extensions: ["mp4"] }],
      defaultPath: `${projectName || "novablend-export"}.mp4`,
    });
    if (!outputPath) return;

    setFps(localFps);
    setProjectSize(previewSize.width, previewSize.height);
    setExporting(true);
    setExportProgress(1, 0, "Starting export…");
    setStatus(`Exporting ${previewSize.width}×${previewSize.height} @ ${localFps}fps…`);

    try {
      const hidden = new Set(
        tracks.filter((t) => t.hidden).map((t) => t.index),
      );
      const fxClips = clips.filter(
        (c) => c.trackKind === "fx" && !hidden.has(c.trackIndex) && !isAdjustClip(c),
      );
      // Adjustment layers → per-clip grade time windows.
      const gradeSpans = new Map<string, GradeSpan[]>();
      for (const c of clips) {
        if (c.trackKind !== "video" || hidden.has(c.trackIndex)) continue;
        const spans = gradeSpansFor(clips, tracks, c);
        if (spans.length) gradeSpans.set(c.id, spans);
      }

      const exportClips = clips
        .filter((c) => {
          if (c.trackKind === "fx") return false;
          return !hidden.has(c.trackIndex);
        })
        .map((c) => {
          const track = tracks.find((t) => t.index === c.trackIndex);
          let next = track?.muted ? { ...c, hasAudio: false } : c;
          if (next.trackKind === "video") {
            const mid = next.start + next.duration * 0.5;
            const fx = fxClips
              .filter((f) => mid >= f.start && mid < f.start + f.duration)
              .sort((a, b) => a.trackIndex - b.trackIndex)
              .at(-1);
            if (fx?.effects?.effect && fx.effects.effect !== "none") {
              next = {
                ...next,
                effects: {
                  ...next.effects,
                  effect: fx.effects.effect,
                  brightness: fx.effects.brightness,
                  contrast: fx.effects.contrast,
                  saturation: fx.effects.saturation,
                  sharpness: fx.effects.sharpness ?? 0,
                  temperature: fx.effects.temperature ?? 0,
                  tint: fx.effects.tint ?? 0,
                  vignetteAmount: fx.effects.vignetteAmount ?? 0,
                },
              };
            }
          }
          return next;
        });

      const result = await exportTimeline({
        clips: exportClips,
        outputPath,
        width: previewSize.width,
        height: previewSize.height,
        fps: localFps,
        backgroundBlur,
        gradeSpans,
      });
      setExportProgress(100, 0, "Done");
      setStatus(result.message + (result.outputPath ? ` → ${result.outputPath}` : ""));
      setShowExportDialog(false);
    } catch (e) {
      const raw = String(e);
      if (/Export cancelled/i.test(raw)) {
        setExportProgress(0, 0, "");
        setStatus("Export cancelled");
        return;
      }
      setStatus(`Export failed: ${raw.slice(0, 220)}`);
      window.alert(`Export failed\n\n${raw.slice(0, 1800)}`);
    } finally {
      setExporting(false);
    }
  }

  const timelineSeconds = clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
  const fmtDur = (s: number) => {
    const t = Math.max(0, Math.round(s));
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
  };
  const presets: [ResPreset, string][] = [
    ["720", "720p"],
    ["1080", "1080p"],
    ["2k", "2K"],
    ["4k", "4K"],
    ["custom", "Custom"],
  ];

  // Portal to <body>: inside the editor layout the timeline ruler / playhead
  // were drawn on top of the dialog and hid part of it.
  return createPortal(
    <div
      className="export-dialog-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !exporting) setShowExportDialog(false);
      }}
    >
      <div className="export-dialog" role="dialog" aria-label="Export video">
        <div className="export-dialog-head">
          <div>
            <div className="export-dialog-title">Export video</div>
            <div className="export-dialog-sub">{projectName || "Untitled project"}</div>
          </div>
          <button
            type="button"
            className="export-dialog-x"
            title="Close"
            disabled={exporting}
            onClick={() => setShowExportDialog(false)}
          >
            <IconClose size={16} />
          </button>
        </div>

        <div className="export-dialog-body">
          <section>
            <div className="field-label">Resolution</div>
            <div className="export-options cols-5">
              {presets.map(([id, label]) => {
                const sz = id === "custom" ? null : sizeFromPreset(aspect, id);
                return (
                  <button
                    key={id}
                    type="button"
                    className={`export-option${resPreset === id ? " on" : ""}`}
                    disabled={exporting}
                    onClick={() => setResPreset(id)}
                  >
                    <span className="export-option-main">{label}</span>
                    <span className="export-option-sub">
                      {sz ? `${sz.width}×${sz.height}` : "Any size"}
                    </span>
                  </button>
                );
              })}
            </div>
            {resPreset === "custom" && (
              <div className="export-custom">
                <label>
                  <span>Width</span>
                  <input
                    className="toolbar-select"
                    type="number"
                    min={16}
                    step={2}
                    value={customW}
                    disabled={exporting}
                    onChange={(e) => setCustomW(Number(e.target.value) || 16)}
                  />
                </label>
                <span className="export-custom-x">×</span>
                <label>
                  <span>Height</span>
                  <input
                    className="toolbar-select"
                    type="number"
                    min={16}
                    step={2}
                    value={customH}
                    disabled={exporting}
                    onChange={(e) => setCustomH(Number(e.target.value) || 16)}
                  />
                </label>
              </div>
            )}
          </section>

          <section>
            <div className="field-label">Frame rate</div>
            <div className="export-options cols-3">
              {([25, 30, 60] as ExportFps[]).map((v) => (
                <button
                  key={v}
                  type="button"
                  className={`export-option${localFps === v ? " on" : ""}`}
                  disabled={exporting}
                  onClick={() => setLocalFps(v)}
                >
                  <span className="export-option-main">{v} fps</span>
                  <span className="export-option-sub">
                    {v === 25 ? "PAL / film" : v === 30 ? "Standard" : "Smooth"}
                  </span>
                </button>
              ))}
            </div>
          </section>

          <div className="export-summary">
            <div>
              <span>Output</span>
              <b>
                {previewSize.width}×{previewSize.height}
              </b>
            </div>
            <div>
              <span>Frame rate</span>
              <b>{localFps} fps</b>
            </div>
            <div>
              <span>Aspect</span>
              <b>{aspect}</b>
            </div>
            <div>
              <span>Length</span>
              <b>{fmtDur(timelineSeconds)}</b>
            </div>
            <div>
              <span>Format</span>
              <b>MP4 · H.264</b>
            </div>
          </div>

          {exporting && (
            <div className="export-progress">
              <div className="export-progress-row">
                <span>{exportMessage || "Exporting…"}</span>
                <span className="export-progress-num">
                  {exportPercent.toFixed(0)}% · {formatEta(exportEtaSeconds)} left
                </span>
              </div>
              <div className="progress-track">
                <div
                  className="progress-fill"
                  style={{ width: `${Math.max(2, exportPercent)}%` }}
                />
              </div>
            </div>
          )}
        </div>

        <div className="export-dialog-foot">
          <button
            type="button"
            className="btn"
            onClick={() => {
              if (exporting) {
                setStatus("Cancelling export…");
                void cancelExport();
              } else {
                setShowExportDialog(false);
              }
            }}
          >
            {exporting ? "Stop export" : "Cancel"}
          </button>
          <button
            type="button"
            className="btn btn-accent export-start"
            disabled={exporting}
            onClick={startExport}
          >
            {exporting ? "Exporting…" : "Export"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
