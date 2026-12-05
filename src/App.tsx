import { getCurrentWindow } from "@tauri-apps/api/window";
import { CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { ExportDialog } from "./components/ExportDialog";
import { HomeScreen } from "./components/HomeScreen";
import { LeftLibrary } from "./components/LeftLibrary";
import { PreviewPlayer } from "./components/PreviewPlayer";
import { PropertiesPanel } from "./components/PropertiesPanel";
import { Timeline } from "./components/Timeline";
import { Toolbar } from "./components/Toolbar";
import { ConfirmDialogHost } from "./components/ui/ConfirmDialog";
import { useAutoSave } from "./hooks/useAutoSave";
import { useEditorHotkeys } from "./hooks/useEditorHotkeys";
import { importMediaFiles, pathsFromDrop } from "./lib/importMediaFiles";
import { useUiZoomHotkeys } from "./lib/uiZoom";
import { loadProjectSnapshot } from "./lib/projects";
import { clampLayout, useEditorStore } from "./store/editorStore";

type ResizeAxis = "left" | "right" | "timeline" | null;

/**
 * Which screen / project is open, kept in sessionStorage: it survives a page
 * reload (F5 / Ctrl+R) but not closing the app, so a reload brings you back
 * into the same project instead of the Home screen.
 */
const SESSION_KEY = "novablend.session";
function readSession(): { view: string; projectPath: string | null } | null {
  try {
    const v = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    return v && typeof v.view === "string" ? v : null;
  } catch {
    return null;
  }
}
const pendingRestore = (() => {
  // Once per page load: a dev hot-update re-runs this module, and must not
  // reload the project from disk over unsaved edits.
  const w = window as unknown as { __nbRestoreChecked?: boolean };
  if (w.__nbRestoreChecked) return null;
  w.__nbRestoreChecked = true;
  const s = readSession();
  return s?.view === "editor" && s.projectPath ? s.projectPath : null;
})();

export default function App() {
  const view = useEditorStore((s) => s.view);
  const status = useEditorStore((s) => s.status);
  const processingCount = useEditorStore((s) => s.processingCount);
  const exporting = useEditorStore((s) => s.exporting);
  const exportPercent = useEditorStore((s) => s.exportPercent);
  const projectName = useEditorStore((s) => s.projectName);
  const dirty = useEditorStore((s) => s.dirty);
  const projectPath = useEditorStore((s) => s.projectPath);
  const leftWidth = useEditorStore((s) => s.layoutLeftWidth);
  const rightWidth = useEditorStore((s) => s.layoutRightWidth);
  const timelineHeight = useEditorStore((s) => s.layoutTimelineHeight);
  const setLayoutSize = useEditorStore((s) => s.setLayoutSize);

  const [resizing, setResizing] = useState<ResizeAxis>(null);
  // Reopening the project that was open before a reload (no Home-screen flash).
  const [restoring, setRestoring] = useState(!!pendingRestore);
  useEffect(() => {
    if (!pendingRestore) return;
    let alive = true;
    void (async () => {
      try {
        const snap = await loadProjectSnapshot(pendingRestore);
        if (!alive) return;
        useEditorStore.getState().loadSnapshot(snap);
        useEditorStore.getState().setStatus(`Reopened “${snap.name}”`);
      } catch (e) {
        // Project moved / deleted: fall back to the Home screen.
        console.warn("[restore] could not reopen project", e);
      } finally {
        if (alive) setRestoring(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (restoring) return;
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ view, projectPath }));
    } catch {
      /* ignore */
    }
  }, [view, projectPath, restoring]);

  // App, not a web page: no browser right-click menu (Inspect, Save as, …) and
  // no developer-tools shortcuts. The editor's own right-click menus still work
  // (they open from their React handlers before this runs).
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => e.preventDefault();
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      const devtools =
        e.key === "F12" ||
        (e.ctrlKey && e.shiftKey && (k === "i" || k === "j" || k === "c")) ||
        (e.ctrlKey && !e.shiftKey && k === "u");
      if (devtools) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);
  const dragRef = useRef<{ axis: ResizeAxis; start: number; value: number } | null>(
    null,
  );
  const shellRef = useRef<HTMLDivElement>(null);

  const onResizeStart = useCallback(
    (axis: Exclude<ResizeAxis, null>, clientPos: number) => {
      const value =
        axis === "left"
          ? leftWidth
          : axis === "right"
            ? rightWidth
            : timelineHeight;
      dragRef.current = { axis, start: clientPos, value };
      setResizing(axis);
    },
    [leftWidth, rightWidth, timelineHeight],
  );

  // Live resize: write the CSS variable straight onto the shell once per frame and
  // only commit to the store on mouse up. Updating the store on every mousemove
  // re-rendered the whole editor (timeline, filmstrips, preview) and made dragging lag.
  useEffect(() => {
    if (!resizing) return;
    const d = dragRef.current;
    const shell = shellRef.current;
    if (!d?.axis || !shell) return;

    const key =
      d.axis === "left"
        ? "leftWidth"
        : d.axis === "right"
          ? "rightWidth"
          : "timelineHeight";
    const cssVar =
      d.axis === "left" ? "--left-w" : d.axis === "right" ? "--right-w" : "--timeline-h";

    let latest = d.value;
    let pending = d.value;
    let raf = 0;

    const flush = () => {
      raf = 0;
      if (pending === latest) return;
      latest = pending;
      shell.style.setProperty(cssVar, `${latest}px`);
    };

    const onMove = (e: MouseEvent) => {
      const delta =
        d.axis === "left"
          ? e.clientX - d.start
          : d.axis === "right"
            ? -(e.clientX - d.start)
            : -(e.clientY - d.start);
      pending = clampLayout(key, d.value + delta);
      if (!raf) raf = requestAnimationFrame(flush);
    };
    const onUp = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      flush();
      setLayoutSize({ [key]: pending });
      dragRef.current = null;
      setResizing(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.cursor =
      resizing === "timeline" ? "row-resize" : "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [resizing, setLayoutSize]);

  useUiZoomHotkeys();
  useEditorHotkeys(view === "editor");
  useAutoSave(view === "editor");

  // Native + HTML5 drag-and-drop import
  useEffect(() => {
    if (view !== "editor") return;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onDragDropEvent((event) => {
        if (event.payload.type === "drop") {
          void importMediaFiles(event.payload.paths);
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        /* HTML5 fallback only */
      });

    const onDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      void pathsFromDrop(e).then((paths) => {
        if (paths.length) void importMediaFiles(paths);
      });
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      unlisten?.();
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [view]);

  if (restoring) {
    return <div className="app-shell" style={{ background: "var(--bg-0)" }} />;
  }

  if (view === "home") {
    return (
      <>
        <HomeScreen />
        <ConfirmDialogHost />
      </>
    );
  }

  return (
    <div
      ref={shellRef}
      className="app-shell"
      style={
        {
          "--left-w": `${leftWidth}px`,
          "--right-w": `${rightWidth}px`,
          "--timeline-h": `${timelineHeight}px`,
        } as CSSProperties
      }
    >
      <Toolbar />
      <ExportDialog />
      <ConfirmDialogHost />

      <main className="editor-main">
        <LeftLibrary />
        <div
          className={`resize-handle-col ${resizing === "left" ? "active" : ""}`}
          title="Drag to resize library"
          onMouseDown={(e) => {
            e.preventDefault();
            onResizeStart("left", e.clientX);
          }}
        />
        <PreviewPlayer />
        <div
          className={`resize-handle-col ${resizing === "right" ? "active" : ""}`}
          title="Drag to resize properties"
          onMouseDown={(e) => {
            e.preventDefault();
            onResizeStart("right", e.clientX);
          }}
        />
        <PropertiesPanel />
      </main>

      <div
        className={`resize-handle-row ${resizing === "timeline" ? "active" : ""}`}
        title="Drag to resize timeline"
        onMouseDown={(e) => {
          e.preventDefault();
          onResizeStart("timeline", e.clientY);
        }}
      />

      <Timeline />

      <footer className="flex items-center gap-2 border-t border-[var(--line)] bg-[var(--bg-1)] px-2 text-[10px] text-[var(--muted)]">
        <span className="truncate">
          {processingCount > 0 || exporting ? (
            <span className="text-[var(--warn)]">
              {exporting ? `Export ${exportPercent.toFixed(0)}% · ${status}` : status}
            </span>
          ) : (
            status
          )}
        </span>
        <span className="ml-auto shrink-0 truncate" title={projectPath || undefined}>
          {projectName}
          {dirty ? "*" : ""}
          {projectPath ? " · saved" : " · unsaved"}
        </span>
      </footer>
    </div>
  );
}
