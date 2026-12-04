import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowLeft, Minus, Square, X } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { useEditorStore } from "../store/editorStore";
import { PreviewProgressEvent } from "../lib/api";
import {
  ALL_MEDIA_EXTENSIONS,
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  importMediaFiles,
  VIDEO_EXTENSIONS,
} from "../lib/importMediaFiles";
import { saveCurrentProject } from "../lib/saveProject";
import { OpenProjectDialog } from "./OpenProjectDialog";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { IconImport } from "./Icons";
import { ZoomControl } from "./ZoomControl";
import { confirmDialog } from "./ui/ConfirmDialog";

function formatEta(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "…";
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.ceil(seconds % 60);
  return `${m}m ${s}s`;
}

export function Toolbar() {
  const {
    updateMedia,
    backgroundBlur,
    setBackgroundBlur,
    clips,
    exporting,
    setShowExportDialog,
    setStatus,
    projectName,
    dirty,
    setView,
    setPlaying,
    lastAutoSavedAt,
  } = useEditorStore();
  const [menuOpen, setMenuOpen] = useState(false);
  const [openProjectOpen, setOpenProjectOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [menuOpen]);

  useEffect(() => {
    const offs: Array<() => void> = [];
    void listen<PreviewProgressEvent>("preview-progress", (event) => {
      const { sourcePath, percent, etaSeconds, message } = event.payload;
      const media = useEditorStore.getState().media.find((m) => m.path === sourcePath);
      if (!media || media.proxyStatus === "native") return;
      updateMedia(media.id, {
        progressPercent: percent,
        progressEtaSeconds: etaSeconds,
        statusMessage: message,
        proxyStatus: "building",
      });
    }).then((fn) => offs.push(fn));

    void listen<{
      sourcePath: string;
      previewPath: string;
      stage: string;
      message: string;
    }>("proxy-ready", (event) => {
      const { sourcePath, previewPath, stage, message } = event.payload;
      const state = useEditorStore.getState();
      const media = state.media.find((m) => m.path === sourcePath);
      if (!media) return;
      // Plays natively already: never swap it onto a proxy.
      if (media.proxyStatus === "native") return;
      const proxyStatus =
        stage === "full" ? "full" : stage === "head" ? "head" : stage === "native" ? "native" : "building";
      updateMedia(media.id, {
        previewPath,
        proxyStatus,
        statusMessage: message,
        progressPercent: stage === "full" || stage === "native" ? 100 : 40,
        readyState: "ready",
      });
      // Hot-swap timeline clips without moving playhead
      useEditorStore.setState((s) => ({
        clips: s.clips.map((c) =>
          c.mediaId === media.id || c.mediaPath === sourcePath
            ? { ...c, previewPath }
            : c,
        ),
      }));
      setStatus(`${media.name}: ${message}`);
    }).then((fn) => offs.push(fn));

    return () => {
      offs.forEach((fn) => fn());
    };
  }, [setStatus, updateMedia]);

  async function onGoHome() {
    if (dirty) {
      const ok = await confirmDialog({
        title: "Leave editor?",
        message: "Unsaved changes will be lost unless you save first.",
        confirmLabel: "Leave",
        danger: true,
      });
      if (!ok) return;
    }
    setPlaying(false);
    setView("home");
  }

  async function onNewProject() {
    if (dirty) {
      const discard = await confirmDialog({
        title: "New Project",
        message: "Unsaved changes will be lost. Go to Home to create a new project?",
        confirmLabel: "Discard changes",
        danger: true,
      });
      if (!discard) return;
    }
    setPlaying(false);
    setView("home");
  }

  async function onSaveProject() {
    await saveCurrentProject();
  }

  function onOpenProject() {
    setOpenProjectOpen(true);
  }

  async function importMedia() {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({
      multiple: true,
      filters: [
        { name: "All media", extensions: ALL_MEDIA_EXTENSIONS },
        { name: "Video", extensions: VIDEO_EXTENSIONS },
        { name: "Audio", extensions: AUDIO_EXTENSIONS },
        { name: "Images", extensions: IMAGE_EXTENSIONS },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (!selected) return;
    const paths = Array.isArray(selected) ? selected : [selected];
    await importMediaFiles(paths);
  }

  const processingMedia = useEditorStore((s) =>
    s.media.find((m) => m.readyState === "processing"),
  );

  const autoLabel =
    lastAutoSavedAt && !dirty
      ? "Auto saved"
      : dirty
        ? "Unsaved changes"
        : lastAutoSavedAt
          ? "Auto saved"
          : "Ready";

  async function winAction(kind: "min" | "max" | "close") {
    try {
      const win = getCurrentWindow();
      if (kind === "min") await win.minimize();
      else if (kind === "max") await win.toggleMaximize();
      else await win.close();
    } catch (e) {
      setStatus(`Window control failed: ${e}`);
    }
  }

  return (
    <header className="titlebar relative flex items-center gap-1.5 border-b border-[var(--line)] bg-[var(--bg-1)] px-2">
      {/* Left cluster — CapCut: logo · menu · projects · autosave */}
      <div className="titlebar-brand" data-tauri-drag-region>
        <img src="/icon.svg" alt="" className="titlebar-logo-img" draggable={false} />
        <span className="titlebar-name" data-tauri-drag-region>
          NovaBlend
        </span>
      </div>

      <div className="relative" ref={menuRef}>
        <button
          type="button"
          className={`btn ${menuOpen ? "btn-accent" : ""}`}
          onClick={() => setMenuOpen((v) => !v)}
        >
          Menu
        </button>
        {menuOpen && (
          <div className="main-menu">
            <div className="main-menu-section">File</div>
            <button
              type="button"
              className="main-menu-item"
              onClick={() => {
                setMenuOpen(false);
                void onNewProject();
              }}
            >
              New Project
            </button>
            <button
              type="button"
              className="main-menu-item"
              onClick={() => {
                setMenuOpen(false);
                void onOpenProject();
              }}
            >
              Open Project…
            </button>
            <button
              type="button"
              className="main-menu-item"
              onClick={() => {
                setMenuOpen(false);
                void onSaveProject();
              }}
            >
              Save Project
              <span className="main-menu-kbd">Ctrl+S</span>
            </button>
            <button
              type="button"
              className="main-menu-item accent"
              onClick={() => {
                setMenuOpen(false);
                if (!clips.length) {
                  setStatus("Add clips to the timeline before exporting");
                  return;
                }
                setShowExportDialog(true);
              }}
            >
              Export Video…
            </button>
            <div className="main-menu-sep" />
            <button
              type="button"
              className="main-menu-item"
              onClick={() => {
                setMenuOpen(false);
                void onGoHome();
              }}
            >
              Projects Dashboard
            </button>
            <div className="main-menu-section">Help</div>
            <button
              type="button"
              className="main-menu-item"
              onClick={() => {
                setMenuOpen(false);
                setShortcutsOpen(true);
              }}
            >
              Keyboard Shortcuts
            </button>
          </div>
        )}
      </div>

      <button
        type="button"
        className="btn btn-icon"
        title="Back to projects"
        onClick={() => void onGoHome()}
      >
        <ArrowLeft size={14} strokeWidth={1.75} />
        Projects
      </button>

      <div
        className={`autosave-pill ${dirty ? "pending" : "ok"}`}
        title={
          lastAutoSavedAt
            ? `Last auto-save ${new Date(lastAutoSavedAt).toLocaleTimeString()}`
            : "Auto-save runs while you edit"
        }
      >
        <span className="autosave-dot" />
        {autoLabel}
      </div>

      {processingMedia && (
        <div className="ml-1 flex max-w-[180px] items-center gap-2">
          <div className="progress-track flex-1">
            <div
              className="progress-fill"
              style={{ width: `${Math.max(2, processingMedia.progressPercent || 0)}%` }}
            />
          </div>
          <span className="whitespace-nowrap text-[10px] text-[var(--warn)]">
            {(processingMedia.progressPercent || 0).toFixed(0)}% · ETA{" "}
            {formatEta(processingMedia.progressEtaSeconds || 0)}
          </span>
        </div>
      )}

      {/* Center — project name */}
      <div
        className="titlebar-center pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
        data-tauri-drag-region
      >
        <div
          className="max-w-[220px] truncate text-center text-[12px] font-semibold tracking-wide text-[var(--text)]"
          title={projectName}
        >
          {projectName}
          {dirty ? "*" : ""}
        </div>
      </div>

      <div className="titlebar-spacer" data-tauri-drag-region />

      {/* Right cluster — Import · Blur · Export · window controls */}
      <button
        type="button"
        className="btn btn-icon"
        onClick={() => void importMedia()}
        disabled={exporting}
        title="Import media"
      >
        <IconImport size={14} />
        Import
      </button>

      <button
        type="button"
        role="switch"
        aria-checked={backgroundBlur}
        className={`toggle-pill${backgroundBlur ? " on" : ""}`}
        title="Blurred background fill behind the video"
        onClick={() => setBackgroundBlur(!backgroundBlur)}
      >
        <span className="toggle-track" aria-hidden>
          <span className="toggle-knob" />
        </span>
        Blur
      </button>

      <button
        type="button"
        className="btn btn-accent btn-cta shrink-0"
        onClick={() => {
          if (!clips.length) {
            setStatus("Add clips to the timeline before exporting");
            return;
          }
          setShowExportDialog(true);
        }}
        disabled={exporting}
      >
        {exporting ? "Exporting…" : "Export"}
      </button>

      <ZoomControl />

      <div className="window-controls">
        <button
          type="button"
          className="win-btn"
          title="Minimize"
          onClick={() => void winAction("min")}
        >
          <Minus size={15} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          className="win-btn"
          title="Maximize"
          onClick={() => void winAction("max")}
        >
          <Square size={12} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          className="win-btn win-close"
          title="Close"
          onClick={() => void winAction("close")}
        >
          <X size={16} strokeWidth={1.5} />
        </button>
      </div>

      <OpenProjectDialog
        open={openProjectOpen}
        onClose={() => setOpenProjectOpen(false)}
      />
      <ShortcutsDialog
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />
    </header>
  );
}
