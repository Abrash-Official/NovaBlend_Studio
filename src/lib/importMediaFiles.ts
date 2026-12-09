import {
  createFreezeClip,
  extractMediaAudio,
  previewThumbPath,
  probeMedia,
  startBackgroundProxy,
} from "./api";
import { nativeDecodeCheck, webviewSupportsHevc } from "./mediaUrl";
import { useEditorStore } from "../store/editorStore";
import { ensurePreviewCopies, ensurePreviewCopy } from "./previewCopy";
import { ensureScrubCopies, ensureScrubCopy } from "./scrubCopy";

function uid() {
  return `media_${Math.random().toString(36).slice(2, 10)}`;
}

/** Everything FFmpeg can read; the WebView plays a subset, the rest gets a preview copy. */
export const VIDEO_EXTENSIONS = [
  "mp4", "m4v", "mov", "qt", "mkv", "webm", "avi", "wmv", "asf", "flv", "f4v",
  "mpg", "mpeg", "m2v", "mpe", "ts", "mts", "m2ts", "3gp", "3g2", "ogv", "vob",
  "mxf", "divx", "dv", "rm", "rmvb", "hevc", "h264", "264", "265",
];
export const AUDIO_EXTENSIONS = [
  "mp3", "wav", "aac", "m4a", "flac", "ogg", "oga", "opus", "weba", "wma", "aif",
  "aiff", "aifc", "ac3", "eac3", "dts", "amr", "ape", "mka", "caf", "au", "snd",
  "mp2", "mpa", "wv", "tta", "alac", "m4b", "ra",
];
export const IMAGE_EXTENSIONS = [
  "jpg", "jpeg", "jfif", "pjpeg", "pjp", "png", "apng", "webp", "gif", "bmp", "dib",
  "tif", "tiff", "avif", "heic", "heif", "ico", "tga", "dds", "psd", "exr", "hdr",
  "jp2", "j2k", "jxl", "pbm", "pgm", "ppm", "pnm", "pcx", "sgi", "ras", "xbm",
  "xpm", "qoi",
];
export const ALL_MEDIA_EXTENSIONS = [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS, ...IMAGE_EXTENSIONS];

const extOf = (path: string) =>
  (path.split(/[/\\]/).pop() || "").split(".").pop()?.toLowerCase() || "";
export const isImagePath = (path: string) => IMAGE_EXTENSIONS.includes(extOf(path));
const isAudioPath = (path: string) => AUDIO_EXTENSIONS.includes(extOf(path));

/** Audio the WebView can play directly (others get an MP3 preview copy). */
const WEB_AUDIO_EXT = ["mp3", "wav", "aac", "m4a", "flac", "ogg", "oga", "opus", "weba", "webm", "mp4", "m4b"];
/** Video containers the WebView can open (others are checked, then proxied). */
const WEB_VIDEO_CONTAINER = ["mp4", "m4v", "mov", "webm"];

export function isMediaPath(path: string) {
  return ALL_MEDIA_EXTENSIONS.includes(extOf(path));
}

/** Image -> still clip (same pipeline as Freeze frame: JPG still + short preview video). */
async function importImage(path: string, name: string) {
  const { addMedia, setStatus } = useEditorStore.getState();
  setStatus(`Importing image: ${name}…`);
  let width = 0;
  let height = 0;
  try {
    const probe = await probeMedia(path);
    width = probe.width;
    height = probe.height;
  } catch {
    /* size falls back to the project size */
  }
  const st = useEditorStore.getState();
  const still = await createFreezeClip({ path, time: 0, duration: 2, fps: st.fps || 30 });
  addMedia({
    id: uid(),
    name,
    path: still.videoPath,
    previewPath: still.videoPath,
    stillPath: still.stillPath,
    thumbPath: still.stillPath,
    duration: 5,
    width: width || st.projectWidth,
    height: height || st.projectHeight,
    hasVideo: true,
    hasAudio: false,
    codec: "image",
    fps: st.fps || 30,
    readyState: "ready",
    statusMessage: "Image · drag edge to set length",
    progressPercent: 100,
    proxyStatus: "native",
  });
  setStatus(`Ready: ${name}`);
}

function isHevc(codec: string) {
  const c = codec.toLowerCase();
  return c.includes("hevc") || c.includes("h265") || c.includes("h.265") || c.includes("hvc1");
}

function isBrowserFriendly(codec: string) {
  const c = codec.toLowerCase();
  return (
    c.includes("h264") ||
    c.includes("avc") ||
    c.includes("vp8") ||
    c.includes("vp9") ||
    c.includes("av01") ||
    c.includes("av1")
  );
}

/** Import local file paths into the media bin (shared by Import button + drag/drop). */
export async function importMediaFiles(paths: string[]) {
  const { addMedia, updateMedia, bumpProcessing, setStatus } =
    useEditorStore.getState();

  const usable = paths.filter(isMediaPath);
  if (!usable.length) {
    setStatus("Unsupported file type — use a video, audio or image file");
    return;
  }

  for (const path of usable) {
    const name = path.split(/[/\\]/).pop() || "media";
    const id = uid();
    try {
      if (isImagePath(path)) {
        await importImage(path, name);
        continue;
      }
      const probe = await probeMedia(path);

      // Instant Ready — editable on timeline immediately (CapCut-like)
      addMedia({
        id,
        name,
        path: probe.path,
        previewPath: probe.path,
        duration: probe.duration || 5,
        width: probe.width,
        height: probe.height,
        codedWidth: probe.codedWidth,
        codedHeight: probe.codedHeight,
        rotation: probe.rotation ?? 0,
        hasVideo: probe.hasVideo,
        hasAudio: probe.hasAudio,
        codec: probe.codec,
        fps: probe.fps || 30,
        readyState: "ready",
        statusMessage: probe.hasVideo ? "Ready" : "Ready",
        progressPercent: 100,
        progressEtaSeconds: 0,
        proxyStatus: "none",
      });

      if (!probe.hasVideo) {
        if (isAudioPath(path) && !WEB_AUDIO_EXT.includes(extOf(path))) {
          // e.g. WMA / AIFF / AC3 / AMR: preview plays an MP3 copy, export uses the original.
          updateMedia(id, { statusMessage: "Preparing preview audio…" });
          setStatus(`Preparing preview audio: ${name}…`);
          try {
            const mp3 = await extractMediaAudio({
              path: probe.path,
              inPoint: 0,
              outPoint: probe.duration || 36000,
            });
            updateMedia(id, { previewPath: mp3, statusMessage: "Ready" });
            useEditorStore.setState((s) => ({
              clips: s.clips.map((c) => (c.mediaId === id ? { ...c, previewPath: mp3 } : c)),
            }));
          } catch (e) {
            updateMedia(id, { statusMessage: `Preview audio failed: ${e}` });
          }
        }
        setStatus(`Ready: ${name}`);
        continue;
      }

      if (isBrowserFriendly(probe.codec) && WEB_VIDEO_CONTAINER.includes(extOf(path))) {
        updateMedia(id, {
          proxyStatus: "native",
          statusMessage: "Ready",
        });
        setStatus(`Ready: ${name}`);
        // 4K AV1 / VP9 without a hardware decoder: lighter copy for the preview.
        ensurePreviewCopy(id);
        ensureScrubCopy(id);
        continue;
      }

      // HEVC / exotic: try native WebView2 hardware decode first. The clip is
      // already on the timeline and editable while this runs. A slow first
      // read of a big file is NOT a failure: only a real decode error builds a
      // proxy (a full proxy re-encodes the whole video on the CPU).
      {
        setStatus(`Checking hardware decode: ${name}…`);
        const check = await nativeDecodeCheck(probe.path, 8000);
        const nativeOk =
          check === "ok" || (check === "timeout" && isHevc(probe.codec) && webviewSupportsHevc());
        if (nativeOk) {
          updateMedia(id, {
            previewPath: probe.path,
            proxyStatus: "native",
            statusMessage: "Ready · native HEVC",
            progressPercent: 100,
          });
          setStatus(`Ready (native): ${name}`);
          continue;
        }
      }

      // Background: edit head (~60s) then full proxy — non-blocking
      bumpProcessing(1);
      updateMedia(id, {
        proxyStatus: "building",
        statusMessage: "Building edit proxy…",
        progressPercent: 2,
      });
      setStatus(`Proxy for “${name}” (timeline already editable)…`);

      void (async () => {
        try {
          await startBackgroundProxy(probe.path);
          // Hot-swap handled by proxy-ready listener in Toolbar / App
          let thumbPath: string | undefined;
          try {
            const state = useEditorStore.getState();
            const item = state.media.find((m) => m.id === id);
            if (item?.previewPath) {
              thumbPath =
                (await previewThumbPath(item.previewPath)) || undefined;
            }
          } catch {
            /* optional */
          }
          if (thumbPath) {
            updateMedia(id, { thumbPath });
          }
        } catch (e) {
          updateMedia(id, {
            statusMessage: `Proxy failed (native path kept): ${e}`,
            proxyStatus: "none",
            progressPercent: 100,
          });
          setStatus(`Proxy failed for ${name}: ${e}`);
        } finally {
          bumpProcessing(-1);
        }
      })();
    } catch (e) {
      setStatus(`Import failed: ${e}`);
    }
  }
}

/**
 * On project open: media left on a preview proxy ("building"/"head", e.g. from
 * an older build or an interrupted job) switches back to the original file when
 * the WebView can decode it natively — no proxy, no FFmpeg, plays instantly.
 */
export async function repairStaleProxies() {
  ensurePreviewCopies();
  ensureScrubCopies();
  const candidates = useEditorStore
    .getState()
    .media.filter(
      (m) =>
        m.hasVideo &&
        m.path &&
        (m.proxyStatus === "building" || m.proxyStatus === "head"),
    );
  for (const item of candidates) {
    const check = await nativeDecodeCheck(item.path, 8000);
    const ok =
      check === "ok" ||
      (check === "timeout" && isHevc(item.codec || "") && webviewSupportsHevc());
    if (!ok) continue;
    const { updateMedia } = useEditorStore.getState();
    updateMedia(item.id, {
      previewPath: item.path,
      proxyStatus: "native",
      statusMessage: "Ready · native",
      progressPercent: 100,
      progressEtaSeconds: 0,
    });
    useEditorStore.setState((s) => ({
      clips: s.clips.map((c) =>
        c.mediaId === item.id ? { ...c, previewPath: item.path } : c,
      ),
    }));
  }
}

/** Manual "Create Proxy" from Media Bin. */
export async function requestCreateProxy(mediaId: string) {
  const { media, updateMedia, bumpProcessing, setStatus } =
    useEditorStore.getState();
  const item = media.find((m) => m.id === mediaId);
  if (!item?.path || !item.hasVideo) return;
  if (item.proxyStatus === "building" || item.proxyStatus === "full") return;

  bumpProcessing(1);
  updateMedia(mediaId, {
    proxyStatus: "building",
    statusMessage: "Building edit proxy…",
    progressPercent: 2,
  });
  setStatus(`Creating proxy: ${item.name}`);
  try {
    await startBackgroundProxy(item.path);
  } catch (e) {
    updateMedia(mediaId, {
      statusMessage: `Proxy failed: ${e}`,
      proxyStatus: item.proxyStatus || "none",
    });
  } finally {
    bumpProcessing(-1);
  }
}

/** Resolve file paths from a browser/Tauri drop event. */
export async function pathsFromDrop(e: DragEvent): Promise<string[]> {
  const paths: string[] = [];
  const files = e.dataTransfer?.files;
  if (files?.length) {
    for (let i = 0; i < files.length; i++) {
      const f = files[i] as File & { path?: string };
      if (f.path) paths.push(f.path);
    }
  }
  if (!paths.length && e.dataTransfer) {
    try {
      const raw = e.dataTransfer.getData("text/uri-list");
      if (raw) {
        for (const line of raw.split(/\r?\n/)) {
          const t = line.trim();
          if (!t || t.startsWith("#")) continue;
          if (t.startsWith("file:///")) {
            let p = decodeURIComponent(t.replace(/^file:\/\/\//, ""));
            if (/^[A-Za-z]:/.test(p) === false && p.startsWith("/")) {
              // unix
            } else if (p.startsWith("/")) {
              p = p.slice(1);
            }
            paths.push(p.replace(/\//g, "\\"));
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return paths;
}
