/**
 * Read-only registry of the preview <video> elements, so the Adjust panel can
 * sample a frame (Auto adjust, Color correction, Color match) without touching
 * the playback code.
 */

const videos = new Map<string, HTMLVideoElement>();

export function registerPreviewVideo(clipId: string, video: HTMLVideoElement) {
  videos.set(clipId, video);
}

export function unregisterPreviewVideo(clipId: string, video?: HTMLVideoElement) {
  if (!video || videos.get(clipId) === video) videos.delete(clipId);
}

export function getPreviewVideo(clipId: string): HTMLVideoElement | null {
  const v = videos.get(clipId);
  if (!v || !v.isConnected || v.readyState < 2 || !v.videoWidth) return null;
  return v;
}
