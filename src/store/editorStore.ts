import { create } from "zustand";
import {
  ASPECT_PRESETS,
  AspectRatioId,
  ClipEffects,
  DEFAULT_EFFECTS,
  DEFAULT_TEXT,
  EFFECT_PRESETS,
  effectsForLook,
  isFxClip,
  isStillClip,
  isTextClip,
  keyframeListKey,
  KeyframeProp,
  LibraryTool,
  MediaItem,
  ProjectSnapshot,
  TextStyle,
  TimelineBundle,
  TimelineClip,
  TimelineTab,
  Track,
} from "../types/editor";
import { getLivePlayhead, setLivePlayhead } from "../lib/playheadClock";
import { ColorGrade, defaultGrade, gradeIsActive } from "../lib/colorGrade";

type HistorySnap = {
  clips: TimelineClip[];
  tracks: Track[];
  selectedClipId: string | null;
};

function uid(prefix = "id") {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

const defaultTracks: Track[] = [
  { id: "v1", kind: "video", name: "V1", index: 0, muted: false, hidden: false, locked: false },
  { id: "f1", kind: "fx", name: "F1 FX", index: 1, muted: false, hidden: false, locked: false },
  { id: "t1", kind: "text", name: "T1 Text", index: 2, muted: false, hidden: false, locked: false },
  { id: "a1", kind: "audio", name: "A1", index: 3, muted: false, hidden: false, locked: false },
];

const LAYOUT_DEFAULTS = { leftWidth: 300, rightWidth: 280, timelineHeight: 280 };

/** Min/max for each resizable panel (px). Shared by the store and the live drag. */
export const LAYOUT_LIMITS = {
  // Minimums keep cards / buttons from being crushed into overlapping text.
  leftWidth: [260, 520],
  rightWidth: [260, 480],
  timelineHeight: [180, 560],
} as const;

export function clampLayout(key: keyof typeof LAYOUT_LIMITS, value: number) {
  const [min, max] = LAYOUT_LIMITS[key];
  return Math.min(max, Math.max(min, value));
}

function kindLabel(kind: Track["kind"], n: number) {
  if (kind === "video") return `V${n}`;
  if (kind === "audio") return `A${n}`;
  if (kind === "text") return `T${n}`;
  return `F${n}`;
}

function normalizeTracks(tracks?: Track[]): Track[] {
  if (!tracks?.length) return defaultTracks.map((t) => ({ ...t }));

  const sorted = [...tracks]
    .filter((t) => t && typeof t.index === "number")
    .sort((a, b) => a.index - b.index);

  const counts: Record<string, number> = {};
  const normalized: Track[] = sorted.map((t, i) => {
    const kind = t.kind || "video";
    counts[kind] = (counts[kind] || 0) + 1;
    return {
      id: t.id || `${kind}_${i}`,
      kind,
      name: t.name || kindLabel(kind, counts[kind]),
      index: i,
      muted: !!t.muted,
      hidden: !!t.hidden,
      locked: !!t.locked,
    };
  });

  for (const def of defaultTracks) {
    if (!normalized.some((t) => t.kind === def.kind)) {
      normalized.push({
        ...def,
        id: `${def.kind}_${normalized.length}`,
        index: normalized.length,
        name: kindLabel(def.kind, 1),
      });
    }
  }

  return normalized
    .sort((a, b) => {
      const order = { video: 0, fx: 1, text: 2, audio: 3 } as const;
      return order[a.kind] - order[b.kind] || a.index - b.index;
    })
    .map((t, i) => ({ ...t, index: i }));
}

function normalizeEffects(fx?: Partial<ClipEffects>): ClipEffects {
  return { ...DEFAULT_EFFECTS(), ...(fx || {}) };
}

function trackLockedForClip(
  tracks: Track[],
  clips: TimelineClip[],
  clipId: string,
): boolean {
  const clip = clips.find((c) => c.id === clipId);
  if (!clip) return false;
  return !!tracks.find((t) => t.index === clip.trackIndex)?.locked;
}

const MEDIA_EXT_RE = /\.(mp4|mov|mkv|webm|avi|mp3|wav|aac|m4a|flac|ogg)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|avi)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|aac|m4a|flac|ogg)$/i;

/** True media-backed clip (not a pure text/FX overlay). */
function looksLikeMediaClip(c: TimelineClip): boolean {
  if (!c.mediaId) return false;
  const path = c.mediaPath || c.previewPath || c.name || '';
  return MEDIA_EXT_RE.test(path) || (!!c.mediaPath && c.mediaPath.length > 0);
}

function inferMediaTrackKind(c: TimelineClip): 'video' | 'audio' {
  const path = c.mediaPath || c.previewPath || c.name || '';
  if (AUDIO_EXT_RE.test(path) && !VIDEO_EXT_RE.test(path)) return 'audio';
  if (c.hasAudio && !VIDEO_EXT_RE.test(path) && /audio/i.test(c.name || '')) {
    return 'audio';
  }
  return 'video';
}

/** Pure text overlay: no media file attached. */
function isPureTextClip(c: TimelineClip): boolean {
  if (c.trackKind === 'fx') return false;
  if (looksLikeMediaClip(c)) return false;
  return c.trackKind === 'text' || !!c.text;
}

function normalizeClip(c: TimelineClip): TimelineClip {
  const effects = normalizeEffects(c.effects);

  // Media clips wrongly tagged as text must become video/audio again
  if (looksLikeMediaClip(c) && c.trackKind !== 'fx' && (c.trackKind === 'text' || !!c.text)) {
    const kind = inferMediaTrackKind(c);
    return {
      ...c,
      effects,
      trackKind: kind,
      text: undefined,
      hasAudio: c.hasAudio ?? kind === 'audio',
    };
  }

  if (isFxClip(c) || c.trackKind === 'fx') {
    return {
      ...c,
      effects,
      trackKind: 'fx',
      hasAudio: false,
      mediaId: c.mediaId || '',
      mediaPath: c.mediaPath || '',
      previewPath: c.previewPath || '',
    };
  }

  if (isPureTextClip(c)) {
    return {
      ...c,
      effects,
      trackKind: 'text',
      hasAudio: false,
      mediaId: '',
      mediaPath: '',
      previewPath: '',
      text: { ...DEFAULT_TEXT(), ...(c.text || {}) },
    };
  }

  return { ...c, effects, text: undefined };
}

/** Keep clip track indices when valid AND kind matches; never overwrite kind from a mismatched track. */
function migrateClipTracks(
  clips: TimelineClip[],
  tracks: Track[],
): TimelineClip[] {
  const byKind = (kind: Track['kind']) =>
    tracks.find((t) => t.kind === kind)?.index ?? 0;

  return clips.map((c) => {
    const base = normalizeClip(c);
    const track = tracks.find((t) => t.index === base.trackIndex);
    if (track && track.kind === base.trackKind) {
      return { ...base, trackIndex: track.index, trackKind: base.trackKind };
    }
    if (base.trackKind === 'fx') {
      return { ...base, trackIndex: byKind('fx'), trackKind: 'fx' as const };
    }
    if (base.trackKind === 'text') {
      return { ...base, trackIndex: byKind('text'), trackKind: 'text' as const };
    }
    if (base.trackKind === 'audio') {
      return {
        ...base,
        trackIndex: byKind('audio'),
        trackKind: 'audio' as const,
      };
    }
    return {
      ...base,
      trackIndex: byKind('video'),
      trackKind: 'video' as const,
    };
  });
}

/** Remove empty extra V/A/T/F layers; keep ≥1 of each kind. Remap clip indices by track id. */
/**
 * Grades used to be stored on the video clip itself (invisible on the
 * timeline). Move each one into an adjustment clip on the FX track that spans
 * the clip and is scoped to its video track.
 */
function migrateClipGradesToLayers(clips: TimelineClip[], tracks: Track[]): TimelineClip[] {
  const fx = tracks.find((t) => t.kind === "fx");
  if (!fx) return clips;
  const added: TimelineClip[] = [];
  const next = clips.map((c) => {
    if (c.trackKind !== "video" || !c.effects?.grade) return c;
    const { grade, ...rest } = c.effects;
    if (gradeIsActive(grade)) {
      const vTrack = tracks.find((t) => t.index === c.trackIndex);
      added.push({
        id: uid("adj"),
        mediaId: "",
        mediaPath: "",
        previewPath: "",
        name: vTrack ? `Adjust · ${vTrack.name}` : "Adjustment",
        trackIndex: fx.index,
        trackKind: "fx",
        hasAudio: false,
        start: c.start,
        duration: c.duration,
        inPoint: 0,
        outPoint: c.duration,
        effects: { ...DEFAULT_EFFECTS(), effect: "adjust", grade },
        adjustTrackId: vTrack?.id,
      });
    }
    return { ...c, effects: rest as ClipEffects };
  });
  return added.length ? [...next, ...added] : next;
}

/**
 * Returns the first FX track, creating "F1" when the project has none, so
 * effects / masks / adjustments always have a timeline row to live on.
 */
function ensureFxTrack(
  get: () => { tracks: Track[] },
  set: (p: { tracks: Track[] }) => void,
): Track | null {
  const existing = get().tracks.find((t) => t.kind === "fx");
  if (existing) return existing;
  const tracks = get().tracks;
  const track: Track = {
    id: uid("fx"),
    kind: "fx",
    name: kindLabel("fx", 1),
    index: tracks.length,
    muted: false,
    hidden: false,
    locked: false,
  };
  set({ tracks: [...tracks, track] });
  return track;
}

function pruneEmptyLayerTracks(
  tracks: Track[],
  clips: TimelineClip[],
): { tracks: Track[]; clips: TimelineClip[] } {
  const ordered = [...tracks].sort((a, b) => a.index - b.index);
  const byKind: Partial<Record<Track["kind"], Track[]>> = {};
  for (const t of ordered) {
    (byKind[t.kind] ||= []).push(t);
  }

  const kept: Track[] = [];
  for (const kind of ["video", "fx", "text", "audio"] as const) {
    const list = byKind[kind] || [];
    const withClips = list.filter((t) =>
      clips.some((c) => c.trackIndex === t.index),
    );
    if (withClips.length) {
      kept.push(...withClips);
    } else if (list.length) {
      kept.push(list[0]);
    } else {
      const def = defaultTracks.find((d) => d.kind === kind);
      if (def) kept.push({ ...def, id: uid(kind) });
    }
  }

  // Preserve relative order among remaining tracks (by previous index)
  kept.sort((a, b) => a.index - b.index);

  const indexMap = new Map<number, number>();
  const nextTracks = kept.map((t, i) => {
    indexMap.set(t.index, i);
    return { ...t, index: i };
  });

  // Renumber labels per kind
  const counts: Record<string, number> = {};
  const renamed = nextTracks.map((t) => {
    counts[t.kind] = (counts[t.kind] || 0) + 1;
    return { ...t, name: kindLabel(t.kind, counts[t.kind]) };
  });

  const nextClips = clips.map((c) => ({
    ...c,
    trackIndex: indexMap.has(c.trackIndex)
      ? (indexMap.get(c.trackIndex) as number)
      : c.trackIndex,
  }));

  return { tracks: renamed, clips: nextClips };
}

export type AppView = "home" | "editor";

interface EditorState {
  view: AppView;
  projectName: string;
  projectPath: string | null;
  dirty: boolean;
  media: MediaItem[];
  tracks: Track[];
  clips: TimelineClip[];
  selectedClipId: string | null;
  /** Ctrl+click multi-selection (always contains selectedClipId when used). Read it through selectedIdsOf(). */
  selectedClipIds: string[];
  playhead: number;
  /** Time the PREVIEW shows instead of the playhead (trim-edge drag, clip
   *  click); the playhead itself stays. Cleared when the playhead moves or
   *  playback starts. null = show the playhead. */
  previewTime: number | null;
  setPreviewTime: (t: number | null) => void;
  /** True while the playhead or a trim edge is being dragged (preview uses
   *  the light scrub copies). */
  scrubbing: boolean;
  setScrubbing: (v: boolean) => void;
  isPlaying: boolean;
  aspect: AspectRatioId;
  projectWidth: number;
  projectHeight: number;
  fps: number;
  backgroundBlur: boolean;
  zoom: number;
  status: string;
  exporting: boolean;
  exportPercent: number;
  exportEtaSeconds: number;
  exportMessage: string;
  showExportDialog: boolean;
  processingCount: number;
  libraryTool: LibraryTool;
  layoutLeftWidth: number;
  layoutRightWidth: number;
  layoutTimelineHeight: number;
  lastAutoSavedAt: number | null;
  magnetEnabled: boolean;
  past: HistorySnap[];
  future: HistorySnap[];
  timelineTabs: TimelineTab[];
  activeTimelineId: string;
  timelineBundles: Record<string, TimelineBundle>;

  setView: (v: AppView) => void;
  setLibraryTool: (t: LibraryTool) => void;
  updateTrack: (index: number, patch: Partial<Track>) => void;
  setLayoutSize: (
    patch: Partial<{
      leftWidth: number;
      rightWidth: number;
      timelineHeight: number;
    }>,
  ) => void;
  isClipLocked: (clipId: string) => boolean;
  setStatus: (s: string) => void;
  setPlayhead: (t: number) => void;
  setPlaying: (v: boolean) => void;
  setAspect: (a: AspectRatioId) => void;
  setBackgroundBlur: (v: boolean) => void;
  setZoom: (z: number) => void;
  setExporting: (v: boolean) => void;
  setExportProgress: (percent: number, etaSeconds: number, message: string) => void;
  setShowExportDialog: (v: boolean) => void;
  setFps: (fps: number) => void;
  setProjectSize: (width: number, height: number) => void;
  setProjectName: (name: string) => void;
  selectClip: (id: string | null) => void;
  /** Ctrl+click: add / remove a clip (and its group) from the selection. */
  toggleClipSelection: (id: string) => void;
  /** Make the clicked clip the primary one without dropping the rest of the selection. */
  focusSelectedClip: (id: string) => void;
  /** Group the selected clips (2+) so they select and move as one. */
  groupSelectedClips: () => void;
  /** Break every group that a selected clip belongs to. */
  ungroupSelectedClips: () => void;
  /** Set several clip starts at once (multi-clip drag), one store update. */
  setClipStarts: (starts: Record<string, number>) => void;
  markDirty: () => void;

  addMedia: (item: MediaItem) => void;
  updateMedia: (id: string, patch: Partial<MediaItem>) => void;
  removeMedia: (id: string) => void;
  /** Adds media at the playhead (or `startAt`) on the first free track of its kind; makes a new track if all are busy there. */
  addClipFromMedia: (mediaId: string, trackIndex?: number, startAt?: number) => void;
  addTextClip: (textPatch?: Partial<TextStyle>) => void;
  /** Add a filter/effect block on the FX track. Without `at`: at the playhead (or replace the selected FX block). */
  addFxClip: (effectId: string, at?: { start: number; duration?: number }) => void;
  addMaskClip: (shape: "box" | "circle" | "rounded" | "square") => void;
  /** Adds an adjustment-layer clip on the FX track and returns its id ("" on failure). */
  addAdjustmentClip: (opts: {
    grade?: ColorGrade;
    start?: number;
    duration?: number;
    /** Limit to this video track (by track id); omit for a global layer */
    trackId?: string;
    select?: boolean;
  }) => string;
  updateClip: (id: string, patch: Partial<TimelineClip>) => void;
  /** Applies to every selected clip; `primaryOnly` for direct manipulation of one clip on the preview. */
  updateSelectedEffects: (patch: Partial<ClipEffects>, opts?: { primaryOnly?: boolean }) => void;
  updateSelectedText: (patch: Partial<TextStyle>) => void;
  removeSelectedClip: () => void;
  removeClip: (id: string) => void;
  splitSelectedAtPlayhead: () => void;
  splitClipAtPlayhead: (id: string) => void;
  duplicateClip: (id: string) => void;
  toggleClipReverse: (id: string) => void;
  insertFreezeMediaClip: (args: {
    afterClipId: string;
    media: MediaItem;
    freezeDuration: number;
    sourceTime: number;
  }) => void;
  trimSelected: (edge: "in" | "out", delta: number) => void;
  trimClip: (
    id: string,
    edge: "in" | "out",
    timelineDelta: number,
  ) => void;
  moveClip: (id: string, newStart: number, newTrack?: number) => void;
  /** CapCut-like: insert a same-kind track above/below an existing one. Returns new track index. */
  insertTrackRelative: (
    kind: Track["kind"],
    relativeIndex: number,
    place: "above" | "below",
  ) => number;
  /** Drop empty extra layers after up/down drag (keep ≥1 of each kind). */
  pruneEmptyTracks: () => void;
  addKeyframe: (prop: KeyframeProp, time: number, value: number) => void;
  toggleKeyframe: (prop: KeyframeProp, time: number, value: number) => void;
  /** Remove all transform keyframes at a local clip time. */
  removeKeyframesAtTime: (clipId: string, time: number) => void;
  /** True if playhead sits on any keyframe of the selected clip. */
  playheadOnKeyframe: () => boolean;
  timelineDuration: () => number;

  setMagnetEnabled: (v: boolean) => void;
  pushHistory: () => void;
  undo: () => void;
  redo: () => void;
  addTimeline: () => void;
  switchTimeline: (id: string) => void;
  applyCropMask: () => void;
  /** Interactive crop mode on the preview stage */
  cropEditing: boolean;
  setCropEditing: (v: boolean) => void;
  /** Hand tool: pan the preview board without moving clips */
  boardPanMode: boolean;
  setBoardPanMode: (v: boolean) => void;
  /** Move selected video clip up/down in the stack (z-order). */
  nudgeClipLayer: (direction: "forward" | "backward" | "front" | "back") => void;
  toggleRemoveBg: () => void;
  addQuickKeyframe: () => void;
  clipboardClip: TimelineClip | null;
  copySelectedClip: () => void;
  pasteClipboard: () => void;

  newProject: (name?: string, aspect?: AspectRatioId) => void;
  loadSnapshot: (snap: ProjectSnapshot) => void;
  toSnapshot: () => ProjectSnapshot;
  bumpProcessing: (delta: number) => void;
}

/** Panel sizes are an app-wide preference (same for every project), kept across reloads / restarts. */
const LAYOUT_KEY = "novablend.layout";
function loadLayoutPref(): typeof LAYOUT_DEFAULTS {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null");
    const pick = (k: keyof typeof LAYOUT_DEFAULTS) =>
      typeof raw?.[k] === "number" && Number.isFinite(raw[k]) ? clampLayout(k, raw[k]) : LAYOUT_DEFAULTS[k];
    return { leftWidth: pick("leftWidth"), rightWidth: pick("rightWidth"), timelineHeight: pick("timelineHeight") };
  } catch {
    return { ...LAYOUT_DEFAULTS };
  }
}
function saveLayoutPref(v: typeof LAYOUT_DEFAULTS) {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(v));
  } catch {
    /* ignore */
  }
}
const initialLayout = loadLayoutPref();

/** The magnet button is global (timeline, preview, sliders) and remembered. */
const MAGNET_KEY = "novablend.magnet";
function loadMagnetPref(): boolean {
  try {
    return localStorage.getItem(MAGNET_KEY) !== "0";
  } catch {
    return true;
  }
}
function saveMagnetPref(v: boolean) {
  try {
    localStorage.setItem(MAGNET_KEY, v ? "1" : "0");
  } catch {
    /* ignore */
  }
}

/**
 * Delete clips and close the hole they leave (ripple delete, like CapCut):
 * every later clip on the SAME track slides left by the deleted length, so
 * 1 | 2 | 3 minus 2 becomes 1 | 3. Gaps that were already there are kept.
 *
 * When a VIDEO clip's hole is closed, what sits on the other tracks after it
 * (filters / adjust layers, overlays, text, audio) slides left by the same
 * amount, so edits made for a part stay on that part. Clips that started
 * inside the deleted piece land where it began. Locked tracks never move.
 */
function rippleRemove(clips: TimelineClip[], ids: Set<string>, tracks: Track[] = []): TimelineClip[] {
  const removed = clips.filter((c) => ids.has(c.id));
  if (!removed.length) return clips;
  const kept = clips.filter((c) => !ids.has(c.id));
  const locked = new Set(tracks.filter((t) => t.locked).map((t) => t.index));
  const EPS = 0.001;
  // Video deletions that actually pull later clips of their own track left.
  const drivers = removed.filter(
    (r) =>
      r.trackKind === "video" &&
      !locked.has(r.trackIndex) &&
      kept.some((c) => c.trackIndex === r.trackIndex && c.start >= r.start + r.duration - EPS),
  );
  const driverTracks = new Set(drivers.map((r) => r.trackIndex));
  return kept.map((c) => {
    let shift = 0;
    for (const r of removed) {
      if (r.trackIndex === c.trackIndex && r.start + r.duration <= c.start + EPS) {
        shift += r.duration;
      }
    }
    if (c.trackIndex !== undefined && !driverTracks.has(c.trackIndex) && !locked.has(c.trackIndex)) {
      for (const r of drivers) {
        if (r.trackIndex === c.trackIndex) continue;
        if (c.start >= r.start - EPS) shift += Math.min(r.duration, Math.max(0, c.start - r.start));
      }
    }
    return shift > 0 ? { ...c, start: Math.max(0, c.start - shift) } : c;
  });
}

/**
 * Every selected clip id: the Ctrl+click selection (or just the primary clip),
 * expanded to whole groups. Code that only sets `selectedClipId` still works.
 */
export function selectedIdsOf(s: {
  clips: TimelineClip[];
  selectedClipId: string | null;
  selectedClipIds: string[];
}): string[] {
  const primary = s.selectedClipId;
  if (!primary) return [];
  const base = new Set(s.selectedClipIds.includes(primary) ? s.selectedClipIds : [primary]);
  const groups = new Set<string>();
  for (const c of s.clips) if (base.has(c.id) && c.groupId) groups.add(c.groupId);
  const out: string[] = [];
  for (const c of s.clips) {
    if (base.has(c.id) || (c.groupId && groups.has(c.groupId))) out.push(c.id);
  }
  return out;
}

function cloneHistory(s: {
  clips: TimelineClip[];
  tracks: Track[];
  selectedClipId: string | null;
}): HistorySnap {
  return {
    clips: structuredClone(s.clips),
    tracks: structuredClone(s.tracks),
    selectedClipId: s.selectedClipId,
  };
}

export const useEditorStore = create<EditorState>((set, get) => ({
  view: "home",
  projectName: "Untitled Project",
  projectPath: null,
  dirty: false,
  media: [],
  tracks: defaultTracks,
  clips: [],
  selectedClipId: null,
  selectedClipIds: [],
  playhead: 0,
  isPlaying: false,
  aspect: "16:9",
  projectWidth: 1920,
  projectHeight: 1080,
  fps: 30,
  backgroundBlur: true,
  zoom: 64,
  status: "Ready — create or open a project to get started",
  exporting: false,
  exportPercent: 0,
  exportEtaSeconds: 0,
  exportMessage: "",
  showExportDialog: false,
  processingCount: 0,
  libraryTool: "media",
  layoutLeftWidth: initialLayout.leftWidth,
  layoutRightWidth: initialLayout.rightWidth,
  layoutTimelineHeight: initialLayout.timelineHeight,
  lastAutoSavedAt: null,
  magnetEnabled: loadMagnetPref(),
  cropEditing: false,
  boardPanMode: false,
  past: [],
  future: [],
  timelineTabs: [{ id: "tl_1", name: "Timeline 01" }],
  activeTimelineId: "tl_1",
  timelineBundles: {},
  clipboardClip: null,

  setView: (v) => set({ view: v }),
  setMagnetEnabled: (v) => {
    saveMagnetPref(v);
    set({ magnetEnabled: v, status: v ? "Magnet on — snapping everywhere" : "Magnet off — no snapping anywhere" });
  },

  copySelectedClip: () => {
    const s = get();
    const clip = s.clips.find((c) => c.id === s.selectedClipId);
    if (!clip) {
      set({ status: "Select a clip to copy" });
      return;
    }
    set({
      clipboardClip: structuredClone(clip),
      status: `Copied “${clip.name}”`,
    });
  },

  pasteClipboard: () => {
    const s = get();
    const src = s.clipboardClip;
    if (!src) {
      set({ status: "Clipboard empty — copy a clip first (Ctrl+C)" });
      return;
    }
    const track = s.tracks.find((t) => t.kind === src.trackKind);
    if (!track) {
      set({ status: "No matching track for paste" });
      return;
    }
    if (track.locked) {
      set({ status: "Track is locked" });
      return;
    }
    get().pushHistory();
    const copy: TimelineClip = {
      ...structuredClone(src),
      id: uid(isTextClip(src) ? "text" : "clip"),
      start: s.playhead,
      trackIndex: track.index,
      trackKind: track.kind,
    };
    set((st) => ({
      clips: [...st.clips, copy],
      selectedClipId: copy.id,
      dirty: true,
      status: `Pasted “${copy.name}”`,
    }));
  },

  pushHistory: () => {
    const s = get();
    const snap = cloneHistory(s);
    set({
      past: [...s.past.slice(-40), snap],
      future: [],
    });
  },

  undo: () => {
    const s = get();
    if (!s.past.length) {
      set({ status: "Nothing to undo" });
      return;
    }
    const prev = s.past[s.past.length - 1];
    const current = cloneHistory(s);
    set({
      past: s.past.slice(0, -1),
      future: [current, ...s.future].slice(0, 40),
      clips: prev.clips,
      tracks: prev.tracks,
      selectedClipId: prev.selectedClipId,
      selectedClipIds: [],
      dirty: true,
      status: "Undo",
    });
  },

  redo: () => {
    const s = get();
    if (!s.future.length) {
      set({ status: "Nothing to redo" });
      return;
    }
    const next = s.future[0];
    const current = cloneHistory(s);
    set({
      future: s.future.slice(1),
      past: [...s.past, current].slice(-40),
      clips: next.clips,
      tracks: next.tracks,
      selectedClipId: next.selectedClipId,
      selectedClipIds: [],
      dirty: true,
      status: "Redo",
    });
  },

  addTimeline: () => {
    const s = get();
    const id = uid("tl");
    const n = s.timelineTabs.length + 1;
    const bundles = {
      ...s.timelineBundles,
      [s.activeTimelineId]: {
        clips: structuredClone(s.clips),
        tracks: structuredClone(s.tracks),
        playhead: s.playhead,
        zoom: s.zoom,
      },
    };
    set({
      timelineBundles: bundles,
      timelineTabs: [...s.timelineTabs, { id, name: `Timeline ${String(n).padStart(2, "0")}` }],
      activeTimelineId: id,
      clips: [],
      tracks: structuredClone(defaultTracks),
      selectedClipId: null,
      playhead: 0,
      past: [],
      future: [],
      dirty: true,
      status: `Created Timeline ${String(n).padStart(2, "0")}`,
    });
  },

  switchTimeline: (id) => {
    const s = get();
    if (id === s.activeTimelineId) return;
    const bundles = {
      ...s.timelineBundles,
      [s.activeTimelineId]: {
        clips: structuredClone(s.clips),
        tracks: structuredClone(s.tracks),
        playhead: s.playhead,
        zoom: s.zoom,
      },
    };
    const next = bundles[id] || {
      clips: [],
      tracks: structuredClone(defaultTracks),
      playhead: 0,
      zoom: s.zoom,
    };
    set({
      timelineBundles: bundles,
      activeTimelineId: id,
      clips: structuredClone(next.clips),
      tracks: structuredClone(next.tracks.length ? next.tracks : defaultTracks),
      playhead: next.playhead,
      zoom: next.zoom || s.zoom,
      selectedClipId: null,
      past: [],
      future: [],
      dirty: true,
      status: `Switched to ${s.timelineTabs.find((t) => t.id === id)?.name || "timeline"}`,
    });
  },

  setCropEditing: (v) => set({ cropEditing: v }),
  setBoardPanMode: (v) =>
    set({
      boardPanMode: v,
      // Pan mode exits crop so tools don't fight
      cropEditing: v ? false : get().cropEditing,
      status: v
        ? "Hand tool on — drag to pan the board (click again to edit)"
        : "Hand tool off — edit clips on the board",
    }),

  applyCropMask: () => {
    const id = get().selectedClipId;
    if (!id) {
      set({ status: "Select a video or image clip to crop" });
      return;
    }
    const clip = get().clips.find((c) => c.id === id);
    if (!clip || (clip.trackKind !== "video" && clip.trackKind !== "fx")) {
      set({ status: "Crop works on video / image clips" });
      return;
    }
    const already = !!clip.effects?.maskEnabled;
    get().pushHistory();
    if (!already) {
      // Start with full video frame — border hugs media like CapCut
      get().updateSelectedEffects({
        maskEnabled: true,
        maskShape: "box",
        cropX: 0,
        cropY: 0,
        cropW: 1,
        cropH: 1,
        maskFeather: 4,
      });
    }
    set({
      cropEditing: true,
      boardPanMode: false,
      status: "Crop mode — drag the video border edges · pick a shape",
    });
  },

  nudgeClipLayer: (direction) => {
    const s = get();
    const clip = s.clips.find((c) => c.id === s.selectedClipId);
    if (!clip || clip.trackKind !== "video") {
      set({ status: "Select a video clip to change layer order" });
      return;
    }
    if (s.isClipLocked(clip.id)) {
      set({ status: "Track is locked" });
      return;
    }
    const videoTracks = s.tracks
      .filter((t) => t.kind === "video")
      .sort((a, b) => a.index - b.index);
    if (videoTracks.length < 2) {
      // Create a layer above/below so stacking is possible
      if (direction === "forward" || direction === "front") {
        get().pushHistory();
        const neu = get().insertTrackRelative("video", clip.trackIndex, "above");
        get().moveClip(clip.id, clip.start, neu);
        set({ status: "Brought to front (new layer)" });
        return;
      }
      get().pushHistory();
      const neu = get().insertTrackRelative("video", clip.trackIndex, "below");
      get().moveClip(clip.id, clip.start, neu);
      set({ status: "Sent to back (new layer)" });
      return;
    }

    // Timeline: lower video index = higher on screen = on top in preview
    const order = videoTracks.map((t) => t.index);
    const pos = order.indexOf(clip.trackIndex);
    if (pos < 0) return;

    let targetPos = pos;
    if (direction === "forward") targetPos = Math.max(0, pos - 1);
    else if (direction === "backward") targetPos = Math.min(order.length - 1, pos + 1);
    else if (direction === "front") targetPos = 0;
    else targetPos = order.length - 1;

    if (targetPos === pos) {
      set({ status: "Already at that layer" });
      return;
    }

    const targetIndex = order[targetPos];
    // Swap clips between tracks (or move into empty target track)
    const other = s.clips.find(
      (c) =>
        c.id !== clip.id &&
        c.trackKind === "video" &&
        c.trackIndex === targetIndex &&
        !(
          c.start + c.duration <= clip.start ||
          clip.start + clip.duration <= c.start
        ),
    );

    get().pushHistory();
    if (other) {
      // Swap track indices for overlapping clips
      set((st) => ({
        clips: st.clips.map((c) => {
          if (c.id === clip.id) return { ...c, trackIndex: targetIndex };
          if (c.id === other.id) return { ...c, trackIndex: clip.trackIndex };
          return c;
        }),
        dirty: true,
        status:
          direction === "forward" || direction === "front"
            ? "Brought forward"
            : "Sent backward",
      }));
    } else {
      get().moveClip(clip.id, clip.start, targetIndex);
      set({
        status:
          direction === "forward" || direction === "front"
            ? "Brought forward"
            : "Sent backward",
      });
    }
  },

  toggleRemoveBg: () => {
    const id = get().selectedClipId;
    if (!id) {
      set({ status: "Select a video clip to remove background" });
      return;
    }
    const clip = get().clips.find((c) => c.id === id);
    if (!clip || clip.trackKind !== "video") {
      set({ status: "Remove background works on video clips" });
      return;
    }
    get().pushHistory();
    const on = !clip.effects?.removeBg;
    get().updateSelectedEffects({ removeBg: on });
    set({ status: on ? "Remove background on" : "Remove background off" });
  },

  addQuickKeyframe: () => {
    const s = get();
    const clip = s.clips.find((c) => c.id === s.selectedClipId);
    if (!clip) {
      set({ status: "Select a clip to add a keyframe" });
      return;
    }
    if (s.playhead < clip.start || s.playhead > clip.start + clip.duration) {
      set({ status: "Move playhead onto the clip, then add a keyframe" });
      return;
    }
    const t = Math.max(0, Math.min(clip.duration, s.playhead - clip.start));
    get().pushHistory();
    get().toggleKeyframe("scale", t, clip.effects.scale ?? 1);
  },
  setLibraryTool: (t) => set({ libraryTool: t }),
  updateTrack: (index, patch) =>
    set((s) => ({
      tracks: s.tracks.map((t) => (t.index === index ? { ...t, ...patch } : t)),
      dirty: true,
    })),
  setLayoutSize: (patch) => {
    set((s) => ({
      layoutLeftWidth:
        patch.leftWidth !== undefined
          ? clampLayout("leftWidth", patch.leftWidth)
          : s.layoutLeftWidth,
      layoutRightWidth:
        patch.rightWidth !== undefined
          ? clampLayout("rightWidth", patch.rightWidth)
          : s.layoutRightWidth,
      layoutTimelineHeight:
        patch.timelineHeight !== undefined
          ? clampLayout("timelineHeight", patch.timelineHeight)
          : s.layoutTimelineHeight,
    }));
    const s = get();
    saveLayoutPref({
      leftWidth: s.layoutLeftWidth,
      rightWidth: s.layoutRightWidth,
      timelineHeight: s.layoutTimelineHeight,
    });
  },
  isClipLocked: (clipId) => {
    const s = get();
    return trackLockedForClip(s.tracks, s.clips, clipId);
  },
  setStatus: (s) => set({ status: s }),
  previewTime: null,
  scrubbing: false,
  setScrubbing: (v) => set({ scrubbing: v }),
  setPreviewTime: (t) => set({ previewTime: t === null ? null : Math.max(0, t) }),
  setPlayhead: (t) => {
    const v = Math.max(0, t);
    setLivePlayhead(v);
    // Moving the playhead ends a "preview only" view (clip click / trim edge).
    set({ playhead: v, previewTime: null });
  },
  setPlaying: (v) => {
    if (!v) {
      set({ isPlaying: false });
      return;
    }
    // Playing while the preview shows a clicked clip's frame: play from THAT
    // frame (the playhead moves there first).
    const pt = get().previewTime;
    if (pt !== null) {
      setLivePlayhead(pt);
      set({ playhead: pt, previewTime: null, isPlaying: true });
    } else {
      set({ isPlaying: true, previewTime: null });
    }
  },
  setAspect: (a) => {
    const p = ASPECT_PRESETS[a];
    set({
      aspect: a,
      projectWidth: p.width,
      projectHeight: p.height,
      dirty: true,
    });
  },
  setBackgroundBlur: (v) => set({ backgroundBlur: v, dirty: true }),
  setZoom: (z) => set({ zoom: Math.min(200, Math.max(24, z)) }),
  setExporting: (v) => set({ exporting: v, ...(v ? {} : { exportPercent: 0, exportMessage: "" }) }),
  setExportProgress: (percent, etaSeconds, message) =>
    set({ exportPercent: percent, exportEtaSeconds: etaSeconds, exportMessage: message }),
  setShowExportDialog: (v) => set({ showExportDialog: v }),
  setFps: (fps) => set({ fps, dirty: true }),
  setProjectSize: (width, height) =>
    set({
      projectWidth: Math.max(16, Math.round(width / 2) * 2),
      projectHeight: Math.max(16, Math.round(height / 2) * 2),
      dirty: true,
    }),
  setProjectName: (name) => set({ projectName: name.trim() || "Untitled Project", dirty: true }),
  selectClip: (id) => set({ selectedClipId: id, selectedClipIds: id ? [id] : [] }),

  toggleClipSelection: (id) => {
    const s = get();
    const clip = s.clips.find((c) => c.id === id);
    if (!clip) return;
    const cur = selectedIdsOf(s);
    const members = clip.groupId
      ? s.clips.filter((c) => c.groupId === clip.groupId).map((c) => c.id)
      : [id];
    if (cur.includes(id)) {
      const next = cur.filter((x) => !members.includes(x));
      const primary =
        s.selectedClipId && next.includes(s.selectedClipId)
          ? s.selectedClipId
          : (next[next.length - 1] ?? null);
      set({ selectedClipIds: next, selectedClipId: primary });
    } else {
      set({ selectedClipIds: [...cur, ...members.filter((m) => !cur.includes(m))], selectedClipId: id });
    }
  },

  focusSelectedClip: (id) => {
    const s = get();
    const cur = selectedIdsOf(s);
    if (!cur.includes(id)) {
      get().selectClip(id);
      return;
    }
    set({ selectedClipIds: cur, selectedClipId: id });
  },

  groupSelectedClips: () => {
    const s = get();
    const ids = selectedIdsOf(s);
    if (ids.length < 2) {
      set({ status: "Ctrl+click 2 or more clips, then Group" });
      return;
    }
    get().pushHistory();
    const gid = uid("group");
    const set_ = new Set(ids);
    set((st) => ({
      clips: st.clips.map((c) => (set_.has(c.id) ? { ...c, groupId: gid } : c)),
      selectedClipIds: ids,
      dirty: true,
      status: `Grouped ${ids.length} clips — they now select and move together`,
    }));
  },

  ungroupSelectedClips: () => {
    const s = get();
    const ids = new Set(selectedIdsOf(s));
    const groups = new Set(
      s.clips.filter((c) => ids.has(c.id) && c.groupId).map((c) => c.groupId as string),
    );
    if (!groups.size) {
      set({ status: "Selected clips are not grouped" });
      return;
    }
    get().pushHistory();
    set((st) => ({
      clips: st.clips.map((c) =>
        c.groupId && groups.has(c.groupId) ? { ...c, groupId: undefined } : c,
      ),
      selectedClipIds: st.selectedClipId ? [st.selectedClipId] : [],
      dirty: true,
      status: groups.size > 1 ? `Ungrouped ${groups.size} groups` : "Ungrouped",
    }));
  },

  setClipStarts: (starts) => {
    set((s) => ({
      clips: s.clips.map((c) => {
        const v = starts[c.id];
        if (v === undefined) return c;
        if (s.tracks.find((t) => t.index === c.trackIndex)?.locked) return c;
        return { ...c, start: Math.max(0, v) };
      }),
      dirty: true,
    }));
  },
  markDirty: () => set({ dirty: true }),
  bumpProcessing: (delta) =>
    set((s) => ({ processingCount: Math.max(0, s.processingCount + delta) })),

  addMedia: (item) =>
    set((s) => ({ media: [...s.media, item], dirty: true })),

  updateMedia: (id, patch) =>
    set((s) => ({
      media: s.media.map((m) => (m.id === id ? { ...m, ...patch } : m)),
      clips: s.clips.map((c) =>
        c.mediaId === id
          ? {
              ...c,
              previewPath: patch.previewPath ?? c.previewPath,
              mediaPath: patch.path ?? c.mediaPath,
            }
          : c,
      ),
      dirty: true,
    })),

  removeMedia: (id) =>
    set((s) => {
      const nextClips = s.clips.filter(
        (c) => isTextClip(c) || c.mediaId !== id,
      );
      return {
        media: s.media.filter((m) => m.id !== id),
        clips: nextClips,
        selectedClipId:
          s.selectedClipId && nextClips.some((c) => c.id === s.selectedClipId)
            ? s.selectedClipId
            : null,
        status: "Media removed from bin",
        dirty: true,
      };
    }),

  addClipFromMedia: (mediaId, trackIndex, startAt) => {
    const media = get().media.find((m) => m.id === mediaId);
    if (!media) return;
    // Instant import: allow timeline edit while proxy builds in background
    if (media.readyState === "error") {
      set({ status: `Cannot add “${media.name}” — preview failed.` });
      return;
    }
    const kind: Track["kind"] = media.hasVideo ? "video" : "audio";
    const start = Math.max(0, startAt ?? get().playhead);
    const len = media.stillPath ? 5 : media.duration;
    const isFree = (index: number) =>
      !get().clips.some(
        (c) =>
          c.trackIndex === index &&
          c.start < start + len - 1e-6 &&
          c.start + c.duration > start + 1e-6,
      );
    // Requested / main track first, then the other tracks of this kind.
    const sameKind = get()
      .tracks.filter((t) => t.kind === kind && !t.locked)
      .sort((a, b) => (kind === "video" ? b.index - a.index : a.index - b.index));
    const preferred = get().tracks.find((t) => t.index === trackIndex && t.kind === kind && !t.locked);
    const candidates = preferred ? [preferred, ...sameKind.filter((t) => t !== preferred)] : sameKind;
    let targetIndex = candidates.find((t) => isFree(t.index))?.index;
    if (targetIndex === undefined && !candidates.length && get().tracks.some((t) => t.kind === kind)) {
      set({ status: `All ${kind} tracks are locked` });
      return;
    }
    get().pushHistory(); // one undo removes the clip (and a track made for it)
    if (targetIndex === undefined) {
      // Busy at the playhead (e.g. a long video): new layer — video/images on
      // top (overlay), audio underneath.
      const all = get().tracks.filter((t) => t.kind === kind).map((t) => t.index);
      const anchor = all.length ? (kind === "video" ? Math.min(...all) : Math.max(...all)) : 0;
      targetIndex = get().insertTrackRelative(kind, anchor, kind === "video" ? "above" : "below");
    }
    const track = get().tracks.find((t) => t.index === targetIndex) ?? get().tracks[0];

    const clip: TimelineClip = {
      id: uid("clip"),
      mediaId: media.id,
      mediaPath: media.path,
      previewPath: media.previewPath || media.path,
      name: media.name,
      trackIndex: track.index,
      trackKind: track.kind === "text" ? "video" : track.kind,
      hasAudio: media.hasAudio,
      start,
      duration: media.duration,
      inPoint: 0,
      outPoint: media.duration,
      effects: DEFAULT_EFFECTS(),
    };
    if (media.stillPath) {
      // Image (or saved freeze): a still that can be stretched; 5 s by default.
      const len = 5;
      Object.assign(clip, {
        duration: len,
        outPoint: len,
        hasAudio: false,
        isStill: true,
        stillPath: media.stillPath,
      });
    }

    const mm = Math.floor(start / 60);
    const ss = (start - mm * 60).toFixed(1).padStart(4, "0");
    set((s) => ({
      clips: [...s.clips, clip],
      selectedClipId: clip.id,
      status: `Added ${media.name} at ${mm}:${ss} on ${track.name}`,
      dirty: true,
    }));
  },

  addTextClip: (textPatch) => {
    const tracks = get().tracks;
    const track = tracks.find((t) => t.kind === "text") ?? {
      id: "t1",
      kind: "text" as const,
      name: "T1 Text",
      index: 2,
      muted: false,
      hidden: false,
      locked: false,
    };
    if (track.locked) {
      set({ status: "Text track is locked" });
      return;
    }
    const playhead = get().playhead;
    const duration = 5;
    const text = { ...DEFAULT_TEXT(), ...(textPatch || {}) };
    const clip: TimelineClip = {
      id: uid("text"),
      mediaId: "",
      mediaPath: "",
      previewPath: "",
      name: text.content.slice(0, 24) || "Text",
      trackIndex: track.index,
      trackKind: "text",
      hasAudio: false,
      start: Math.max(0, playhead),
      duration,
      inPoint: 0,
      outPoint: duration,
      effects: DEFAULT_EFFECTS(),
      text,
    };
    set((s) => ({
      clips: [...s.clips, clip],
      selectedClipId: clip.id,
      tracks: s.tracks.some((t) => t.kind === "text")
        ? s.tracks
        : [...s.tracks.filter((t) => t.kind !== "audio"), track, ...s.tracks.filter((t) => t.kind === "audio")],
      status: "Added text — drag on preview to position",
      dirty: true,
    }));
  },

  addFxClip: (effectId, at) => {
    const s = get();
    const track = ensureFxTrack(get, set);
    if (!track) {
      set({ status: "FX track missing" });
      return;
    }
    if (track.locked) {
      set({ status: "FX track is locked" });
      return;
    }
    if (effectId === "none") {
      set({ status: "Pick a filter or effect to add on F1" });
      return;
    }
    // Dropped from the library at a time → always a new block there.
    const selected = at
      ? undefined
      : s.clips.find((c) => c.id === s.selectedClipId);
    const DEFAULT_FX_SECONDS = 5;
    const start = at
      ? Math.max(0, at.start)
      : selected?.trackKind === "fx"
        ? selected.start
        : Math.max(0, s.playhead);
    const duration = at?.duration
      ? Math.max(0.2, at.duration)
      : selected?.trackKind === "fx"
        ? selected.duration
        : DEFAULT_FX_SECONDS;

    const label =
      EFFECT_PRESETS.find((p) => p.id === effectId)?.label || effectId;

    // Replacing effect on an existing selected FX clip — reset tune to that look’s defaults
    if (selected?.trackKind === "fx") {
      set((st) => ({
        clips: st.clips.map((c) =>
          c.id === selected.id
            ? {
                ...c,
                name: label,
                effects: effectsForLook(effectId),
              }
            : c,
        ),
        dirty: true,
        status: `Updated FX: ${label} — tweak values in Properties`,
      }));
      return;
    }

    const clip: TimelineClip = {
      id: uid("fx"),
      mediaId: "",
      mediaPath: "",
      previewPath: "",
      name: label,
      trackIndex: track.index,
      trackKind: "fx",
      hasAudio: false,
      start,
      duration,
      inPoint: 0,
      outPoint: duration,
      effects: effectsForLook(effectId),
    };
    get().pushHistory();
    set((st) => ({
      clips: [...st.clips, clip],
      selectedClipId: clip.id,
      dirty: true,
      status: `Added ${label} at ${start.toFixed(1)}s for ${duration.toFixed(1)}s — drag or stretch the block on F1, tune it in Properties`,
    }));
  },

  addAdjustmentClip: (opts) => {
    const s = get();
    const track = ensureFxTrack(get, set);
    if (!track) {
      set({ status: "FX track missing" });
      return "";
    }
    if (track.locked) {
      set({ status: "FX track is locked" });
      return "";
    }
    const start = Math.max(0, opts.start ?? s.playhead);
    const duration = Math.max(0.2, opts.duration ?? 5);
    const scope = opts.trackId ? s.tracks.find((t) => t.id === opts.trackId) : undefined;
    const clip: TimelineClip = {
      id: uid("adj"),
      mediaId: "",
      mediaPath: "",
      previewPath: "",
      name: scope ? `Adjust · ${scope.name}` : "Adjustment",
      trackIndex: track.index,
      trackKind: "fx",
      hasAudio: false,
      start,
      duration,
      inPoint: 0,
      outPoint: duration,
      effects: { ...DEFAULT_EFFECTS(), effect: "adjust", grade: opts.grade ?? defaultGrade() },
      adjustTrackId: scope?.id,
    };
    set((st) => ({
      clips: [...st.clips, clip],
      ...(opts.select ? { selectedClipId: clip.id } : {}),
      dirty: true,
      status: scope
        ? `Adjustment added on the timeline for ${scope.name} · drag its ends to change where it applies`
        : "Adjustment layer added · it grades every video under it",
    }));
    return clip.id;
  },

  addMaskClip: (shape) => {
    const s = get();
    const track = ensureFxTrack(get, set);
    if (!track) {
      set({ status: "FX track missing" });
      return;
    }
    if (track.locked) {
      set({ status: "FX track is locked" });
      return;
    }
    const selected = s.clips.find((c) => c.id === s.selectedClipId);
    const video =
      selected?.trackKind === "video"
        ? selected
        : s.clips.find(
            (c) =>
              c.trackKind === "video" &&
              s.playhead >= c.start &&
              s.playhead < c.start + c.duration,
          );
    if (!video) {
      set({ status: "Select a video clip first, then add a mask" });
      return;
    }

    const label =
      shape === "circle"
        ? "Mask · Circle"
        : shape === "rounded"
          ? "Mask · Round"
          : shape === "square"
            ? "Mask · Square"
            : "Mask · Rect";
    const clip: TimelineClip = {
      id: uid("mask"),
      mediaId: "",
      mediaPath: "",
      previewPath: "",
      name: label,
      trackIndex: track.index,
      trackKind: "fx",
      hasAudio: false,
      start: video.start,
      duration: Math.max(0.5, video.duration),
      inPoint: 0,
      outPoint: Math.max(0.5, video.duration),
      effects: {
        ...DEFAULT_EFFECTS(),
        effect: "mask",
        maskEnabled: true,
        maskShape: shape,
        maskFeather: 10,
        cropX: 0.12,
        cropY: 0.12,
        cropW: 0.76,
        cropH: 0.76,
      },
    };
    set((st) => ({
      clips: [...st.clips, clip],
      selectedClipId: clip.id,
      dirty: true,
      libraryTool: "effects",
      status: `Added ${label} on F1 — trim length · edit shape in Mask tab`,
    }));
  },

  updateClip: (id, patch) => {
    const s = get();
    if (trackLockedForClip(s.tracks, s.clips, id)) {
      set({ status: "Track is locked" });
      return;
    }
    set((st) => ({
      clips: st.clips.map((c) => {
        if (c.id !== id) return c;
        const next = { ...c, ...patch };
        if (patch.text) {
          next.text = { ...(c.text || DEFAULT_TEXT()), ...patch.text };
          if (patch.text.content !== undefined) {
            next.name = patch.text.content.trim().slice(0, 28) || "Text";
          }
        }
        if (
          patch.inPoint !== undefined ||
          patch.outPoint !== undefined ||
          patch.effects?.speed !== undefined
        ) {
          const speed = Math.max(0.05, next.effects.speed || 1);
          next.duration = Math.max(0.05, (next.outPoint - next.inPoint) / speed);
        }
        return next;
      }),
      dirty: true,
    }));
  },

  updateSelectedEffects: (patch, opts) => {
    const id = get().selectedClipId;
    if (!id) return;
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked" });
      return;
    }
    const st0 = get();
    const targets = new Set(
      (opts?.primaryOnly ? [id] : selectedIdsOf(st0)).filter((x) => !st0.isClipLocked(x)),
    );
    set((s) => ({
      clips: s.clips.map((c) => {
        if (!targets.has(c.id)) return c;
        let effects = { ...c.effects, ...patch };
        const onClip =
          s.playhead >= c.start - 0.001 &&
          s.playhead <= c.start + c.duration + 0.001;
        const localT = Math.max(
          0,
          Math.min(c.duration, s.playhead - c.start),
        );
        const keyed: KeyframeProp[] = [
          "scale",
          "opacity",
          "posX",
          "posY",
          "rotation",
        ];
        for (const prop of keyed) {
          if (patch[prop] === undefined) continue;
          const key = keyframeListKey(prop);
          let list = [...(effects[key] || [])];
          // CapCut-like: once a prop has keyframes, edits auto-upsert at playhead
          if (!list.length || !onClip) continue;
          const idx = list.findIndex((k) => Math.abs(k.time - localT) <= 0.05);
          const value = Number(patch[prop]);
          if (idx >= 0) {
            list[idx] = { time: list[idx].time, value };
          } else {
            // Seed t=0 with previous value so mid-clip edits animate correctly
            if (!list.some((k) => k.time <= 0.05) && localT > 0.05) {
              const prev =
                prop === "scale"
                  ? c.effects.scale
                  : prop === "opacity"
                    ? c.effects.opacity
                    : prop === "posX"
                      ? c.effects.posX ?? 0
                      : prop === "posY"
                        ? c.effects.posY ?? 0
                        : c.effects.rotation;
              list.push({ time: 0, value: prev });
            }
            list.push({ time: localT, value });
            list = list.sort((a, b) => a.time - b.time);
          }
          effects = { ...effects, [key]: list };
        }
        if (patch.speed !== undefined && c.id !== id && !isStillClip(c) && !isTextClip(c) && !isFxClip(c)) {
          // Other selected clips: keep the same source range at the new speed.
          const sp = Math.max(0.05, patch.speed || 1);
          return { ...c, effects, duration: Math.max(0.05, (c.outPoint - c.inPoint) / sp) };
        }
        return { ...c, effects };
      }),
      dirty: true,
    }));
  },

  updateSelectedText: (patch) => {
    const id = get().selectedClipId;
    if (!id) return;
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked" });
      return;
    }
    const targets = new Set(selectedIdsOf(get()));
    set((s) => ({
      clips: s.clips.map((c) => {
        if (!targets.has(c.id) || !isTextClip(c) || s.tracks.find((t) => t.index === c.trackIndex)?.locked) return c;
        if (c.id !== id && patch.content !== undefined) {
          // Typing edits only the clip being edited; styles apply to all selected.
          const { content: _content, ...style } = patch;
          void _content;
          return { ...c, text: { ...(c.text || DEFAULT_TEXT()), ...style } };
        }
        const text = { ...(c.text || DEFAULT_TEXT()), ...patch };
        return {
          ...c,
          text,
          name:
            patch.content !== undefined
              ? patch.content.trim().slice(0, 28) || "Text"
              : c.name,
        };
      }),
      dirty: true,
    }));
  },

  removeSelectedClip: () => {
    const s = get();
    const ids = selectedIdsOf(s);
    if (!ids.length) return;
    get().pushHistory();
    if (ids.length === 1) {
      get().removeClip(ids[0]);
      return;
    }
    const gone = new Set(ids.filter((x) => !s.isClipLocked(x)));
    set((st) => ({
      clips: rippleRemove(st.clips, gone, st.tracks),
      selectedClipId: null,
      selectedClipIds: [],
      status: gone.size < ids.length ? `Removed ${gone.size} clips (locked tracks kept)` : `Removed ${gone.size} clips`,
      dirty: true,
    }));
  },

  removeClip: (id) => {
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked — unlock to delete" });
      return;
    }
    set((s) => ({
      clips: rippleRemove(s.clips, new Set([id]), s.tracks),
      selectedClipId: s.selectedClipId === id ? null : s.selectedClipId,
      status: "Clip removed",
      dirty: true,
    }));
  },

  splitSelectedAtPlayhead: () => {
    const id = get().selectedClipId;
    if (!id) return;
    get().splitClipAtPlayhead(id);
  },

  splitClipAtPlayhead: (id) => {
    const { playhead, clips } = get();
    const clip = clips.find((c) => c.id === id);
    if (!clip) return;
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked" });
      return;
    }
    if (playhead <= clip.start || playhead >= clip.start + clip.duration) {
      set({ status: "Move playhead onto the clip to split" });
      return;
    }
    const speed = Math.max(0.05, clip.effects.speed || 1);
    const local = playhead - clip.start;
    const splitSrc = clip.inPoint + local * speed;
    const left: TimelineClip = {
      ...clip,
      id: uid("clip"),
      outPoint: splitSrc,
      duration: (splitSrc - clip.inPoint) / speed,
      text: clip.text ? { ...clip.text } : undefined,
    };
    const right: TimelineClip = {
      ...clip,
      id: uid("clip"),
      start: playhead,
      inPoint: splitSrc,
      duration: (clip.outPoint - splitSrc) / speed,
      text: clip.text ? { ...clip.text } : undefined,
    };
    set((s) => ({
      clips: [...s.clips.filter((c) => c.id !== clip.id), left, right],
      selectedClipId: right.id,
      status: "Clip split",
      dirty: true,
    }));
  },

  duplicateClip: (id) => {
    const clip = get().clips.find((c) => c.id === id);
    if (!clip) return;
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked" });
      return;
    }
    const copy: TimelineClip = {
      ...clip,
      id: uid(isTextClip(clip) ? "text" : "clip"),
      start: clip.start + clip.duration,
      effects: {
        ...clip.effects,
        scaleKeyframes: [...(clip.effects.scaleKeyframes || [])],
        opacityKeyframes: [...(clip.effects.opacityKeyframes || [])],
        posXKeyframes: [...(clip.effects.posXKeyframes || [])],
        posYKeyframes: [...(clip.effects.posYKeyframes || [])],
        rotationKeyframes: [...(clip.effects.rotationKeyframes || [])],
      },
      text: clip.text ? { ...clip.text } : undefined,
      isStill: clip.isStill,
      stillPath: clip.stillPath,
    };
    set((s) => ({
      clips: [...s.clips, copy],
      selectedClipId: copy.id,
      status: `Duplicated “${clip.name}”`,
      dirty: true,
    }));
  },

  toggleClipReverse: (id) => {
    const clip = get().clips.find((c) => c.id === id);
    if (!clip || isTextClip(clip)) {
      set({ status: "Reverse works on video/audio clips" });
      return;
    }
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked" });
      return;
    }
    const next = !clip.effects.reverse;
    set((s) => ({
      clips: s.clips.map((c) =>
        c.id === id ? { ...c, effects: { ...c.effects, reverse: next } } : c,
      ),
      selectedClipId: id,
      status: next ? "Clip set to reverse" : "Reverse off",
      dirty: true,
    }));
  },

  insertFreezeMediaClip: ({ afterClipId, media, freezeDuration, sourceTime }) => {
    const state = get();
    const clip = state.clips.find((c) => c.id === afterClipId);
    if (!clip) return;
    const playhead = state.playhead;
    if (playhead <= clip.start || playhead >= clip.start + clip.duration) {
      set({ status: "Move playhead onto the clip to freeze" });
      return;
    }
    const speed = Math.max(0.05, clip.effects.speed || 1);
    const splitSrc = sourceTime;
    const left: TimelineClip = {
      ...clip,
      id: uid("clip"),
      outPoint: splitSrc,
      duration: Math.max(0.05, (splitSrc - clip.inPoint) / speed),
    };
    const freeze: TimelineClip = {
      id: uid("clip"),
      mediaId: media.id,
      mediaPath: media.path,
      previewPath: media.previewPath || media.path,
      name: "Freeze",
      trackIndex: clip.trackIndex,
      trackKind: "video",
      hasAudio: false,
      start: playhead,
      duration: freezeDuration,
      inPoint: 0,
      outPoint: freezeDuration,
      effects: DEFAULT_EFFECTS(),
      isStill: true,
      stillPath: media.stillPath || media.path,
    };
    const right: TimelineClip = {
      ...clip,
      id: uid("clip"),
      start: playhead + freezeDuration,
      inPoint: splitSrc,
      duration: Math.max(0.05, (clip.outPoint - splitSrc) / speed),
    };

    set((s) => {
      const shifted = s.clips
        .filter((c) => c.id !== clip.id)
        .map((c) => {
          if (c.trackIndex !== clip.trackIndex) return c;
          if (c.start >= playhead) {
            return { ...c, start: c.start + freezeDuration };
          }
          return c;
        });
      return {
        media: s.media.some((m) => m.id === media.id) ? s.media : [...s.media, media],
        clips: [...shifted, left, freeze, right],
        selectedClipId: freeze.id,
        status: `Freeze frame added (${freezeDuration}s)`,
        dirty: true,
      };
    });
  },

  trimSelected: (edge, delta) => {
    const id = get().selectedClipId;
    if (!id) return;
    get().trimClip(id, edge, delta);
  },

  trimClip: (id, edge, timelineDelta) => {
    const clip = get().clips.find((c) => c.id === id);
    if (!clip) return;
    const track = get().tracks.find((t) => t.index === clip.trackIndex);
    if (track?.locked) return;
    const media = get().media.find((m) => m.id === clip.mediaId);
    // Text / FX / freeze can be stretched freely
    const freeLen = isTextClip(clip) || isStillClip(clip) || isFxClip(clip);
    const mediaDur = freeLen
      ? Math.max(clip.outPoint + 120, 600)
      : (media?.duration ?? Math.max(clip.outPoint, clip.inPoint + 0.05));
    const speed = Math.max(0.05, clip.effects.speed || 1);
    const sourceDelta = timelineDelta * speed;
    const minLen = 0.05;

    if (edge === "in") {
      const nextIn = Math.min(
        clip.outPoint - minLen,
        Math.max(0, clip.inPoint + sourceDelta),
      );
      const shifted = (nextIn - clip.inPoint) / speed;
      get().updateClip(id, {
        inPoint: nextIn,
        start: Math.max(0, clip.start + shifted),
        duration: (clip.outPoint - nextIn) / speed,
      });
    } else {
      const nextOut = Math.min(
        mediaDur,
        Math.max(clip.inPoint + minLen, clip.outPoint + sourceDelta),
      );
      get().updateClip(id, {
        outPoint: nextOut,
        duration: (nextOut - clip.inPoint) / speed,
      });
    }
  },

  moveClip: (id, newStart, newTrack) => {
    set((s) => ({
      clips: s.clips.map((c) => {
        if (c.id !== id) return c;
        const currentTrack = s.tracks.find((t) => t.index === c.trackIndex);
        if (currentTrack?.locked) return c;

        const track =
          newTrack !== undefined
            ? s.tracks.find((t) => t.index === newTrack)
            : undefined;
        if (track?.locked) return c;

        // Only allow dropping onto a track of the same kind
        if (track && track.kind !== c.trackKind) {
          return { ...c, start: Math.max(0, newStart) };
        }

        // Never change clip kind on move — only same-kind drops reach here
        return {
          ...c,
          start: Math.max(0, newStart),
          trackIndex: track?.index ?? c.trackIndex,
          trackKind: c.trackKind,
        };
      }),
      dirty: true,
    }));
  },

  insertTrackRelative: (kind, relativeIndex, place) => {
    const s = get();
    const relative = s.tracks.find((t) => t.index === relativeIndex);
    const sameKind = s.tracks
      .filter((t) => t.kind === kind)
      .sort((a, b) => a.index - b.index);
    const anchor = relative?.kind === kind ? relative : sameKind[0];
    if (!anchor) return relativeIndex;

    const insertAt =
      place === "above"
        ? Math.max(0, anchor.index)
        : Math.min(s.tracks.length, anchor.index + 1);

    const n = sameKind.length + 1;
    const newTrack: Track = {
      id: uid(kind),
      kind,
      name: kindLabel(kind, n),
      index: insertAt,
      muted: false,
      hidden: false,
      locked: false,
    };

    const nextTracks = [
      ...s.tracks.slice(0, insertAt).map((t) => ({ ...t })),
      newTrack,
      ...s.tracks.slice(insertAt).map((t) => ({ ...t, index: t.index + 1 })),
    ].map((t, i) => ({ ...t, index: i }));

    // Remap clip track indices after the insertion point
    const nextClips = s.clips.map((c) => {
      if (c.trackIndex >= insertAt) {
        return { ...c, trackIndex: c.trackIndex + 1 };
      }
      return c;
    });

    // Renumber names for this kind
    let k = 0;
    const renamed = nextTracks.map((t) => {
      if (t.kind !== kind) return t;
      k += 1;
      return { ...t, name: kindLabel(kind, k) };
    });

    set({
      tracks: renamed,
      clips: nextClips,
      dirty: true,
    });
    return insertAt;
  },

  pruneEmptyTracks: () => {
    const s = get();
    // Also repair clips whose kind was remapped onto the wrong track
    const repaired = migrateClipTracks(s.clips, s.tracks);
    const pruned = pruneEmptyLayerTracks(s.tracks, repaired);
    const tracksSame =
      pruned.tracks.length === s.tracks.length &&
      pruned.tracks.every(
        (t, i) => t.id === s.tracks[i]?.id && t.index === s.tracks[i]?.index,
      );
    const clipsSame =
      pruned.clips.length === s.clips.length &&
      pruned.clips.every(
        (c, i) =>
          c.id === s.clips[i]?.id &&
          c.trackIndex === s.clips[i]?.trackIndex &&
          c.trackKind === s.clips[i]?.trackKind,
      );
    if (tracksSame && clipsSame) return;
    set({
      tracks: pruned.tracks,
      clips: pruned.clips,
      dirty: true,
    });
  },

  addKeyframe: (prop, time, value) => {
    const id = get().selectedClipId;
    if (!id) return;
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked" });
      return;
    }
    const key = keyframeListKey(prop);
    set((s) => ({
      clips: s.clips.map((c) => {
        if (c.id !== id) return c;
        const list = c.effects[key] || [];
        const existing = list.filter((k) => Math.abs(k.time - time) > 0.001);
        return {
          ...c,
          effects: {
            ...c.effects,
            [key]: [...existing, { time, value }].sort((a, b) => a.time - b.time),
          },
        };
      }),
      status: `Keyframe added · ${prop}`,
      dirty: true,
    }));
  },

  toggleKeyframe: (prop, time, value) => {
    const id = get().selectedClipId;
    if (!id) return;
    if (get().isClipLocked(id)) {
      set({ status: "Track is locked" });
      return;
    }
    const key = keyframeListKey(prop);
    const clip = get().clips.find((c) => c.id === id);
    if (!clip) return;
    const list = [...(clip.effects[key] || [])];
    const removing = list.some((k) => Math.abs(k.time - time) <= 0.05);
    let next = list;
    if (removing) {
      next = list.filter((k) => Math.abs(k.time - time) > 0.05);
    } else {
      next = [...list, { time, value }];
      if (list.length === 0 && time > 0.05) {
        const base =
          prop === "scale"
            ? clip.effects.scale
            : prop === "opacity"
              ? clip.effects.opacity
              : prop === "posX"
                ? clip.effects.posX ?? 0
                : prop === "posY"
                  ? clip.effects.posY ?? 0
                  : clip.effects.rotation;
        next.push({ time: 0, value: base });
      }
      next.sort((a, b) => a.time - b.time);
    }
    set((s) => ({
      clips: s.clips.map((c) =>
        c.id === id ? { ...c, effects: { ...c.effects, [key]: next } } : c,
      ),
      status: removing ? `Removed ${prop} keyframe` : `Added ${prop} keyframe`,
      dirty: true,
    }));
  },

  removeKeyframesAtTime: (clipId, time) => {
    if (get().isClipLocked(clipId)) {
      set({ status: "Track is locked" });
      return;
    }
    const props: KeyframeProp[] = [
      "scale",
      "opacity",
      "posX",
      "posY",
      "rotation",
    ];
    set((s) => ({
      clips: s.clips.map((c) => {
        if (c.id !== clipId) return c;
        let effects = { ...c.effects };
        let removed = 0;
        for (const prop of props) {
          const key = keyframeListKey(prop);
          const list = effects[key] || [];
          const next = list.filter((k) => Math.abs(k.time - time) > 0.05);
          if (next.length !== list.length) {
            removed += list.length - next.length;
            effects = { ...effects, [key]: next };
          }
        }
        return removed ? { ...c, effects } : c;
      }),
      status: "Keyframe removed",
      dirty: true,
    }));
  },

  playheadOnKeyframe: () => {
    const s = get();
    const clip = s.clips.find((c) => c.id === s.selectedClipId);
    if (!clip) return false;
    const localT = s.playhead - clip.start;
    if (localT < -0.05 || localT > clip.duration + 0.05) return false;
    const props: KeyframeProp[] = [
      "scale",
      "opacity",
      "posX",
      "posY",
      "rotation",
    ];
    for (const prop of props) {
      const list = clip.effects[keyframeListKey(prop)] || [];
      if (list.some((k) => Math.abs(k.time - localT) <= 0.05)) return true;
    }
    return false;
  },

  timelineDuration: () => {
    const clips = get().clips;
    if (!clips.length) return 10;
    return Math.max(
      1,
      clips.reduce((m, c) => Math.max(m, c.start + c.duration), 0),
    );
  },

  newProject: (name, aspect) => {
    const a = aspect || "16:9";
    const p = ASPECT_PRESETS[a];
    set({
      projectName: name?.trim() || "Untitled Project",
      projectPath: null,
      dirty: true,
      media: [],
      tracks: defaultTracks.map((t) => ({ ...t })),
      clips: [],
      selectedClipId: null,
      playhead: 0,
      isPlaying: false,
      aspect: a,
      projectWidth: p.width,
      projectHeight: p.height,
      fps: 30,
      backgroundBlur: true,
      zoom: 64,
      status: `New project: ${name?.trim() || "Untitled Project"}`,
      processingCount: 0,
      view: "editor",
      libraryTool: "media",
      past: [],
      future: [],
      timelineTabs: [{ id: "tl_1", name: "Timeline 01" }],
      activeTimelineId: "tl_1",
      timelineBundles: {},
    });
  },

  loadSnapshot: (snap) => {
    // Media stuck on an old preview proxy goes back to the original file when
    // it decodes natively (runs after the project is shown, non-blocking).
    window.setTimeout(() => {
      void import("../lib/importMediaFiles").then((m) => m.repairStaleProxies());
    }, 0);
    set({
      projectName: snap.name,
      projectPath: snap.filePath || null,
      dirty: false,
      media: snap.media.map((m) => ({
        ...m,
        readyState: m.readyState || "ready",
        statusMessage: m.statusMessage || "Ready",
        previewPath: m.previewPath || m.path,
      })),
      ...(() => {
        const tracks = normalizeTracks(snap.tracks);
        const clips = migrateClipTracks(snap.clips, tracks);
        const pruned = pruneEmptyLayerTracks(tracks, clips);
        return {
          tracks: pruned.tracks,
          clips: migrateClipGradesToLayers(pruned.clips, pruned.tracks),
        };
      })(),
      selectedClipId: null,
      playhead: snap.playhead || 0,
      isPlaying: false,
      aspect: snap.aspect,
      projectWidth: snap.projectWidth,
      projectHeight: snap.projectHeight,
      fps: snap.fps,
      backgroundBlur: snap.backgroundBlur,
      zoom: snap.zoom || 64,
      status: `Opened project: ${snap.name}`,
      processingCount: 0,
      view: "editor",
      libraryTool: "media",
      past: [],
      future: [],
      timelineTabs: snap.timelineTabs?.length
        ? snap.timelineTabs
        : [{ id: "tl_1", name: "Timeline 01" }],
      activeTimelineId: snap.activeTimelineId || "tl_1",
      timelineBundles: snap.timelineBundles || {},
    });
  },

  toSnapshot: () => {
    const s = get();
    const bundles = {
      ...s.timelineBundles,
      [s.activeTimelineId]: {
        clips: s.clips,
        tracks: s.tracks,
        playhead: s.playhead,
        zoom: s.zoom,
      },
    };
    return {
      version: 1 as const,
      name: s.projectName,
      savedAt: new Date().toISOString(),
      filePath: s.projectPath || undefined,
      aspect: s.aspect,
      fps: s.fps,
      backgroundBlur: s.backgroundBlur,
      projectWidth: s.projectWidth,
      projectHeight: s.projectHeight,
      playhead: s.playhead,
      zoom: s.zoom,
      media: s.media,
      clips: s.clips,
      tracks: s.tracks,
      timelineTabs: s.timelineTabs,
      activeTimelineId: s.activeTimelineId,
      timelineBundles: bundles,
    };
  },
}));

// The timeline needle reads the live playhead clock. Some paths (opening a
// project, switching / creating timelines) write `playhead` straight into the
// store, which left the needle at the old position while the preview used the
// new time (e.g. text visible under the needle but not drawn). Mirror every
// store playhead change into the live clock while paused; during playback the
// preview's clock is the source of truth.
useEditorStore.subscribe((s, prev) => {
  if (s.playhead !== prev.playhead && !s.isPlaying && getLivePlayhead() !== s.playhead) {
    setLivePlayhead(s.playhead);
  }
});
