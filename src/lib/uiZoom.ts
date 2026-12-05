import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useEffect } from "react";
import { create } from "zustand";

/** Whole-window UI zoom (like Chrome's Ctrl + / Ctrl -), in percent. */
export const ZOOM_MIN = 30;
export const ZOOM_MAX = 300;
export const ZOOM_DEFAULT = 100;
const ZOOM_STEP = 10;
const STORAGE_KEY = "novablend.uiZoom";

export function clampZoom(pct: number) {
  if (!Number.isFinite(pct)) return ZOOM_DEFAULT;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(pct)));
}

function loadZoom() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? clampZoom(Number(raw)) : ZOOM_DEFAULT;
  } catch {
    return ZOOM_DEFAULT;
  }
}

function saveZoom(pct: number) {
  try {
    localStorage.setItem(STORAGE_KEY, String(pct));
  } catch {
    /* storage unavailable */
  }
}

let usingCssFallback = false;

async function applyZoom(pct: number) {
  const scale = pct / 100;
  if (!usingCssFallback) {
    try {
      await getCurrentWebview().setZoom(scale);
      return;
    } catch {
      // Not running in Tauri or permission missing: fall back to CSS zoom.
      usingCssFallback = true;
    }
  }
  document.documentElement.style.zoom = String(scale);
}

type ZoomState = {
  zoom: number;
  setZoom: (pct: number) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
};

export const useUiZoom = create<ZoomState>((set, get) => ({
  zoom: loadZoom(),
  setZoom: (pct) => {
    const next = clampZoom(pct);
    set({ zoom: next });
    saveZoom(next);
    void applyZoom(next);
  },
  // Step to the next multiple of 10 so 82% -> 90% / 80%, like Chrome-style steps.
  zoomIn: () => {
    const z = get().zoom;
    get().setZoom(Math.floor(z / ZOOM_STEP) * ZOOM_STEP + ZOOM_STEP);
  },
  zoomOut: () => {
    const z = get().zoom;
    get().setZoom(Math.ceil(z / ZOOM_STEP) * ZOOM_STEP - ZOOM_STEP);
  },
  resetZoom: () => get().setZoom(ZOOM_DEFAULT),
}));

/** Apply the saved zoom on startup and listen for Ctrl +/-/0 and Ctrl + wheel. */
export function useUiZoomHotkeys() {
  useEffect(() => {
    void applyZoom(useUiZoom.getState().zoom);

    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey || e.metaKey) return;
      const z = useUiZoom.getState();
      const { key, code } = e;
      if (key === "+" || key === "=" || code === "NumpadAdd") {
        e.preventDefault();
        z.zoomIn();
      } else if (key === "-" || key === "_" || code === "NumpadSubtract") {
        e.preventDefault();
        z.zoomOut();
      } else if (key === "0" || code === "Numpad0") {
        e.preventDefault();
        z.resetZoom();
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      // Timeline / preview use Ctrl + wheel for their own zoom: only stop the
      // browser page zoom here and let the event reach them.
      const t = e.target as Element | null;
      if (t && typeof t.closest === "function" && t.closest("[data-ctrl-wheel]")) return;
      e.stopPropagation();
      if (e.deltaY < 0) useUiZoom.getState().zoomIn();
      else if (e.deltaY > 0) useUiZoom.getState().zoomOut();
    };

    window.addEventListener("keydown", onKey, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("wheel", onWheel, true);
    };
  }, []);
}
