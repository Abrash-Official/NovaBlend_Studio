import { convertFileSrc } from "@tauri-apps/api/core";
import { requestCreateProxy } from "../lib/importMediaFiles";
import { useEditorStore } from "../store/editorStore";
import { IconTrash } from "./Icons";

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

export function MediaBin({ embedded = false }: { embedded?: boolean }) {
  const media = useEditorStore((s) => s.media);
  const addClipFromMedia = useEditorStore((s) => s.addClipFromMedia);
  const removeMedia = useEditorStore((s) => s.removeMedia);
  const processingCount = useEditorStore((s) => s.processingCount);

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
      <div className="panel-scroll flex flex-col gap-1.5 p-2">
        {media.length === 0 && (
          <div
            className="media-empty"
          >
            Import media to begin.
          </div>
        )}
        {media.map((item) => {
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
                      <video src={convertFileSrc(thumb)} muted preload="metadata" />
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
