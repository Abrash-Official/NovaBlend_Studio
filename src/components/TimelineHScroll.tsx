import { RefObject, useEffect, useRef } from "react";

/**
 * Themed horizontal scrollbar for the timeline.
 *
 * The native bar's thumb shrinks to a dot on long timelines (an 80-minute clip
 * is ~800k px wide), so this draws its own track + thumb with a minimum width.
 * Position updates go straight to the DOM (no React re-render per scroll).
 */
const MIN_THUMB = 56;

export function TimelineHScroll({
  scrollRef,
  leftInset,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Pixels covered by the pinned track headers on the left */
  leftInset: number;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startScroll: number } | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!el || !track || !thumb) return;

    // Sizes only change on resize (cached from ResizeObserver, which runs after
    // layout); scrolling just moves the thumb, once per frame.
    let max = 0;
    let trackW = 0;
    let thumbW = 0;
    let raf = 0;
    const place = () => {
      raf = 0;
      if (max <= 1) return;
      const x = (Math.min(max, el.scrollLeft) / max) * (trackW - thumbW);
      thumb.style.transform = `translate3d(${x}px,0,0)`;
    };
    const measure = () => {
      max = el.scrollWidth - el.clientWidth;
      trackW = track.clientWidth;
      if (max <= 1 || trackW <= 0) {
        track.dataset.idle = "1";
        thumbW = trackW;
        thumb.style.width = `${trackW}px`;
        thumb.style.transform = "translate3d(0,0,0)";
        return;
      }
      delete track.dataset.idle;
      thumbW = Math.max(MIN_THUMB, Math.min(trackW, (el.clientWidth / el.scrollWidth) * trackW));
      thumb.style.width = `${thumbW}px`;
      place();
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(place);
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(track);
    // Content width changes with zoom / clip edits; watch the inner box too.
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    measure();
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [scrollRef]);

  function ratio() {
    const el = scrollRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!el || !track || !thumb) return 0;
    const free = track.clientWidth - thumb.offsetWidth;
    return free > 0 ? (el.scrollWidth - el.clientWidth) / free : 0;
  }

  function onThumbDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    const el = scrollRef.current;
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startScroll: el.scrollLeft };
    trackRef.current?.setAttribute("data-drag", "1");
  }

  function onThumbMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    const el = scrollRef.current;
    if (!d || !el) return;
    el.scrollLeft = d.startScroll + (e.clientX - d.startX) * ratio();
  }

  function onThumbUp(e: React.PointerEvent<HTMLDivElement>) {
    dragRef.current = null;
    trackRef.current?.removeAttribute("data-drag");
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  }

  /** Click on the empty track: page towards the click (like a native bar). */
  function onTrackDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || e.target !== e.currentTarget) return;
    const el = scrollRef.current;
    const thumb = thumbRef.current;
    if (!el || !thumb) return;
    const tr = thumb.getBoundingClientRect();
    const page = el.clientWidth * 0.9;
    el.scrollBy({ left: e.clientX < tr.left ? -page : page, behavior: "smooth" });
  }

  return (
    <div className="tl-hscroll" style={{ paddingLeft: leftInset }}>
      <div ref={trackRef} className="tl-hscroll-track" onPointerDown={onTrackDown}>
        <div
          ref={thumbRef}
          className="tl-hscroll-thumb"
          onPointerDown={onThumbDown}
          onPointerMove={onThumbMove}
          onPointerUp={onThumbUp}
          onPointerCancel={onThumbUp}
        />
      </div>
    </div>
  );
}
