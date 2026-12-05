import { useEffect, useMemo, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { requestCreateProxy } from "../lib/importMediaFiles";
import { useEditorStore } from "../store/editorStore";
import { IconClose, IconSearch, IconTrash } from "./Icons";
import type { MediaItem } from "../types/editor";

type MediaKind = "video" | "audio" | "image";
type MediaFilter = "all" | MediaKind;

const FILTERS: { id: MediaFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "video", label: "Videos" },
  { id: "audio", label: "Audios" },
  { id: "image", label: "Images" },
];

/** Images are imported as stills (codec "image" + a still JPG). */
function kindOf(item: MediaItem): MediaKind {
  if (item.codec === "image" || item.stillPath) return "image";
  return item.hasVideo ? "video" : "audio";
}

/** 0:07, 1:23, 1:23:45 (tabular numbers via CSS). */
function formatDuration(seconds: number) {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function formatEta(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "calc…";
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  const m = Math.floor(seconds / 60);
  const s = Math.ceil(seconds % 60);
  return `${m}m ${s}s left`;
}

/** One small still per video file, shared by every card that shows it. */
const stillCache = new Map<string, string>();

/**
 * First frame of a video as a small image. A live <video> per card kept a
 * decoder (and, for 4K files, ~100 MB of frames) alive for as long as the
 * Media panel was open; this grabs one frame and lets the decoder go.
 */
function VideoThumb({ path }: { path: string }) {
  const [still, setStill] = useState(() => stillCache.get(path) || "");
  useEffect(() => {
    if (stillCache.has(path)) {
      setStill(stillCache.get(path)!);
      return;
    }
    let done = false;
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    v.crossOrigin = "anonymous";
    const release = () => {
      try {
        v.removeAttribute("src");
        v.load();
      } catch {
        /* ignore */
      }
    };
    const grab = () => {
      if (done || !v.videoWidth) return;
      done = true;
      try {
        const w = 160;
        const h = Math.max(1, Math.round((w * v.videoHeight) / v.videoWidth));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        c.getContext("2d")?.drawImage(v, 0, 0, w, h);
        const url = c.toDataURL("image/jpeg", 0.8);
        stillCache.set(path, url);
        setStill(url);
      } catch {
        /* cross-origin / decode failure: keep the placeholder */
      }
      release();
    };
    v.addEventListener("loadeddata", () => {
      // A frame a little in avoids black fade-ins.
      if (v.duration > 1) v.currentTime = Math.min(1, v.duration / 3);
      else grab();
    });
    v.addEventListener("seeked", grab);
    v.src = convertFileSrc(path);
    return () => {
      done = true;
      release();
    };
  }, [path]);
  return still ? <img src={still} alt="" draggable={false} /> : null;
}

export function MediaBin({ embedded = false }: { embedded?: boolean }) {
  const media = useEditorStore((s) => s.media);
  const addClipFromMedia = useEditorStore((s) => s.addClipFromMedia);
  const removeMedia = useEditorStore((s) => s.removeMedia);
  const processingCount = useEditorStore((s) => s.processingCount);
  const [filter, setFilter] = useState<MediaFilter>("all");
  const [query, setQuery] = useState("");

  const counts = useMemo(() => {
    const c = { all: media.length, video: 0, audio: 0, image: 0 };
    for (const m of media) c[kindOf(m)]++;
    return c;
  }, [media]);

  const shown = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return media.filter((m) => {
      if (filter !== "all" && kindOf(m) !== filter) return false;
      const name = m.name.toLowerCase();
      return words.every((w) => name.includes(w));
    });
  }, [media, filter, query]);

  const body = (
    <>
      <div className="panel-header">
        <span className="panel-title">Project Media</span>
        {processingCount > 0 && (
          <span className="ml-auto text-[10px] normal-case tracking-normal text-[var(--warn)]">
            Processing {processingCount}
          </span>
        )}
      </div>
      {media.length > 0 && (
        <div className="media-filter-bar">
          <label className="media-search">
            <IconSearch size={13} />
            <input
              type="text"
              value={query}
              placeholder="Search media"
              spellCheck={false}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setQuery("");
                  (e.target as HTMLInputElement).blur();
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="media-search-clear"
                title="Clear search"
                onClick={() => setQuery("")}
              >
                <IconClose size={12} />
              </button>
            )}
          </label>
          <div className="media-tabs" role="tablist">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={filter === f.id}
                className={`media-tab${filter === f.id ? " active" : ""}`}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
                <span className="media-tab-count">{counts[f.id]}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="panel-scroll flex flex-col gap-1.5 p-2">
        {media.length === 0 && (
          <div
            className="media-empty"
          >
            Import media to begin.
          </div>
        )}
        {media.length > 0 && shown.length === 0 && (
          <div className="media-empty">
            {query.trim()
              ? `No ${filter === "all" ? "media" : FILTERS.find((f) => f.id === filter)!.label.toLowerCase()} matching “${query.trim()}”.`
              : `No ${FILTERS.find((f) => f.id === filter)!.label.toLowerCase()} in this project yet.`}
          </div>
        )}
        {shown.map((item) => {
          const building = item.proxyStatus === "building";
          const busy = item.readyState === "processing";
          const errored = item.readyState === "error";
          const pct = Math.max(0, Math.min(100, item.progressPercent || 0));
          const thumb =
            item.thumbPath || (item.readyState === "ready" ? item.previewPath : "");
          const canProxy =
            item.hasVideo &&
            !item.stillPath && // images / stills need no proxy
            item.proxyStatus !== "building" &&
            item.proxyStatus !== "full" &&
            item.readyState !== "error";
          const meta = [
            item.hasVideo && item.width ? `${item.width}×${item.height}` : item.hasVideo ? "" : "Audio",
            item.statusMessage || item.codec,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <div
              key={item.id}
              className={`media-card${building || busy ? " busy" : ""}${errored ? " error" : ""}`}
            >
              <button
                type="button"
                className="media-card-main"
                disabled={errored}
                onDoubleClick={() => !errored && addClipFromMedia(item.id)}
                onClick={() => !errored && addClipFromMedia(item.id)}
                title={`${item.name}
Click to add to timeline`}
              >
                <div className="media-thumb">
                  {item.hasVideo && item.readyState === "ready" && thumb ? (
                    thumb.toLowerCase().endsWith(".jpg") ||
                    thumb.toLowerCase().endsWith(".jpeg") ||
                    thumb.toLowerCase().endsWith(".png") ? (
                      <img src={convertFileSrc(thumb)} alt="" draggable={false} />
                    ) : (
                      <VideoThumb path={thumb} />
                    )
                  ) : (
                    <span className="media-thumb-label">
                      {item.hasVideo ? (busy ? `${pct.toFixed(0)}%` : "VIDEO") : "AUDIO"}
                    </span>
                  )}
                  {item.duration > 0 && (
                    <span className="media-duration">{formatDuration(item.duration)}</span>
                  )}
                </div>
                <div className="media-info">
                  <div className="media-name">{item.name}</div>
                  {building || busy ? (
                    <>
                      <div className="progress-track mt-1">
                        <div className="progress-fill" style={{ width: `${Math.max(2, pct)}%` }} />
                      </div>
                      <div className="media-meta warn">
                        {pct.toFixed(0)}% · {formatEta(item.progressEtaSeconds || 0)}
                      </div>
                    </>
                  ) : (
                    <div className={`media-meta${errored ? " error" : ""}`} title={meta}>
                      {meta}
                    </div>
                  )}
                </div>
              </button>
              <div className="media-actions">
                {canProxy && (
                  <button
                    type="button"
                    className="btn media-proxy-btn"
                    title="Create lighter H.264 edit proxy"
                    onClick={(e) => {
                      e.stopPropagation();
                      void requestCreateProxy(item.id);
                    }}
                  >
                    Proxy
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-icon btn-danger media-delete-btn"
                  title="Remove from Media Bin"
                  disabled={building}
                  onClick={(e) => {
                    e.stopPropagation();
                    removeMedia(item.id);
                  }}
                >
                  <IconTrash size={13} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );

  if (embedded) {
    return <div className="flex h-full min-h-0 flex-col overflow-hidden">{body}</div>;
  }

  return (
    <aside className="panel flex h-full flex-col overflow-hidden">{body}</aside>
  );
}
