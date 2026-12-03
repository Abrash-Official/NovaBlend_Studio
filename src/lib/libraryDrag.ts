/**
 * Drag a library card (filter, effect, animation) onto the timeline.
 * Pointer-based (no HTML5 drag & drop, which WebView2 routes to the OS):
 * a small ghost follows the cursor; a short click still works as a click.
 */
import { useEditorStore } from "../store/editorStore";

/** Same header width as the timeline's track labels (Timeline.tsx). */
const TRACK_HEADER_W = 100;

export interface DropPoint {
  clientX: number;
  clientY: number;
  /** Timeline time under the cursor, or null when not over the timeline. */
  time: number | null;
  /** Timeline clip under the cursor (by data-clip-id), if any. */
  clipId: string | null;
}

export function timelinePointAt(clientX: number, clientY: number): DropPoint {
  const scroll = document.querySelector<HTMLElement>(".tl-scroll");
  let time: number | null = null;
  if (scroll) {
    const r = scroll.getBoundingClientRect();
    const x = clientX - r.left + scroll.scrollLeft - TRACK_HEADER_W;
    if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom && x >= 0) {
      time = x / Math.max(1, useEditorStore.getState().zoom);
    }
  }
  const el = document.elementFromPoint(clientX, clientY);
  const clipEl = el?.closest<HTMLElement>("[data-clip-id]");
  return { clientX, clientY, time, clipId: clipEl?.dataset.clipId ?? null };
}

function fmt(t: number) {
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(1).padStart(4, "0")}`;
}

/**
 * Call from a card's onPointerDown. `hint` says what a drop there would do
 * (null = can't drop here); `onDrop` performs it.
 */
export function beginLibraryDrag(
  e: React.PointerEvent,
  opts: {
    label: string;
    image?: string;
    hint: (p: DropPoint) => string | null;
    onDrop: (p: DropPoint) => void;
  },
) {
  if (e.button !== 0) return;
  const startX = e.clientX;
  const startY = e.clientY;
  let ghost: HTMLDivElement | null = null;
  let text: HTMLSpanElement | null = null;
  const target = e.currentTarget as HTMLElement;

  const move = (ev: PointerEvent) => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
      ghost = document.createElement("div");
      ghost.className = "lib-drag-ghost";
      if (opts.image) {
        const img = document.createElement("img");
        img.src = opts.image;
        img.alt = "";
        ghost.appendChild(img);
      }
      text = document.createElement("span");
      ghost.appendChild(text);
      document.body.appendChild(ghost);
      document.body.classList.add("lib-dragging");
    }
    ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 10}px)`;
    const hint = opts.hint(timelinePointAt(ev.clientX, ev.clientY));
    if (text) text.textContent = hint ? `${opts.label} · ${hint}` : `${opts.label} · drag onto the timeline`;
    ghost.classList.toggle("ok", !!hint);
  };
  const up = (ev: PointerEvent) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("keydown", key);
    if (!ghost) return; // plain click
    ghost.remove();
    document.body.classList.remove("lib-dragging");
    // Swallow the click that follows a drag.
    const stop = (ce: Event) => {
      ce.stopPropagation();
      ce.preventDefault();
    };
    target.addEventListener("click", stop, { capture: true, once: true });
    window.setTimeout(() => target.removeEventListener("click", stop, { capture: true }), 0);
    const p = timelinePointAt(ev.clientX, ev.clientY);
    if (opts.hint(p)) opts.onDrop(p);
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !ghost) return;
    ghost.remove();
    ghost = null;
    document.body.classList.remove("lib-dragging");
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("keydown", key);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("keydown", key);
}

export const fmtDropTime = fmt;
