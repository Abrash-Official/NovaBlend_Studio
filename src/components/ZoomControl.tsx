import { Minus, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { clampZoom, useUiZoom, ZOOM_MAX, ZOOM_MIN } from "../lib/uiZoom";

/** Title-bar zoom control: [-] [ 100 ]% [+]. The number is editable (e.g. 82, 123). */
export function ZoomControl() {
  const zoom = useUiZoom((s) => s.zoom);
  const setZoom = useUiZoom((s) => s.setZoom);
  const zoomIn = useUiZoom((s) => s.zoomIn);
  const zoomOut = useUiZoom((s) => s.zoomOut);
  const [draft, setDraft] = useState(String(zoom));

  useEffect(() => {
    setDraft(String(zoom));
  }, [zoom]);

  function commit() {
    const n = Number(draft.replace("%", "").trim());
    if (!draft.trim() || !Number.isFinite(n)) {
      setDraft(String(zoom));
      return;
    }
    const next = clampZoom(n);
    setZoom(next);
    setDraft(String(next));
  }

  return (
    <div
      className="zoom-control"
      title={`UI zoom (${ZOOM_MIN}-${ZOOM_MAX}%). Ctrl + / Ctrl - / Ctrl 0`}
    >
      <button
        type="button"
        className="zoom-btn"
        onClick={zoomOut}
        disabled={zoom <= ZOOM_MIN}
        aria-label="Zoom out"
      >
        <Minus size={12} strokeWidth={2} />
      </button>
      <input
        className="zoom-input"
        value={draft}
        inputMode="numeric"
        aria-label="Zoom percent"
        onChange={(e) => setDraft(e.target.value.replace(/[^\d%]/g, ""))}
        onFocus={(e) => e.target.select()}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            commit();
            e.currentTarget.blur();
          } else if (e.key === "Escape") {
            setDraft(String(zoom));
            e.currentTarget.blur();
          }
          e.stopPropagation();
        }}
      />
      <span className="zoom-pct">%</span>
      <button
        type="button"
        className="zoom-btn"
        onClick={zoomIn}
        disabled={zoom >= ZOOM_MAX}
        aria-label="Zoom in"
      >
        <Plus size={12} strokeWidth={2} />
      </button>
    </div>
  );
}
