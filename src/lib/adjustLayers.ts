/**
 * Adjustment layers (CapCut-style): colour grades live in their own clips on
 * the FX track, so they show on the timeline and can be trimmed, moved,
 * stretched and deleted like any other clip.
 *
 *  - Scoped adjustment (`adjustTrackId` set): applies to video on that track
 *    only. Created from a video clip's Adjust tab, it initially spans that clip.
 *    Track ids are stable, so splitting / moving clips along the track keeps it.
 *    Where its track has NO video at that moment (e.g. the edit continues on
 *    another track after a split), it applies to the video shown under it,
 *    like a global one — otherwise that part of the layer did nothing.
 *  - Global adjustment (no `adjustTrackId`, or its track was deleted): applies
 *    to every video clip under it.
 *
 * At any instant a video clip gets ONE grade: the newest active scoped layer for
 * its track, else the newest active global layer, else the clip's own legacy
 * grade (projects graded before adjustment layers existed).
 */

import type { ColorGrade } from "./colorGrade";
import { gradeIsActive } from "./colorGrade";
import type { TimelineClip, Track } from "../types/editor";

export const ADJUST_EFFECT = "adjust";

export function isAdjustClip(c: TimelineClip | null | undefined): boolean {
  return !!c && c.trackKind === "fx" && c.effects?.effect === ADJUST_EFFECT;
}

function trackOf(tracks: Track[], index: number) {
  return tracks.find((t) => t.index === index);
}

/** True when `adj` targets video on `videoTrack` (scoped or global). */
export function adjustAppliesToTrack(adj: TimelineClip, videoTrack: Track | undefined, tracks: Track[]): boolean {
  const scope = adj.adjustTrackId;
  if (!scope) return true;
  if (!tracks.some((t) => t.id === scope)) return true; // orphan → global
  return !!videoTrack && videoTrack.id === scope;
}

function isScoped(adj: TimelineClip, tracks: Track[]) {
  return !!adj.adjustTrackId && tracks.some((t) => t.id === adj.adjustTrackId);
}

/** True when the adjustment's target track shows a video clip at time t. */
function scopeTrackHasVideoAt(clips: TimelineClip[], tracks: Track[], trackId: string, t: number) {
  const tr = tracks.find((x) => x.id === trackId);
  if (!tr || tr.hidden) return false;
  return clips.some(
    (v) => v.trackKind === "video" && v.trackIndex === tr.index && t >= v.start && t < v.start + v.duration,
  );
}

/** Adjustment clips active at time t that apply to this video clip, newest last. */
export function adjustLayersAt(
  clips: TimelineClip[],
  tracks: Track[],
  videoClip: TimelineClip,
  t: number,
): TimelineClip[] {
  const vTrack = trackOf(tracks, videoClip.trackIndex);
  return clips.filter((c) => {
    if (!isAdjustClip(c)) return false;
    if (t < c.start || t >= c.start + c.duration) return false;
    if (trackOf(tracks, c.trackIndex)?.hidden) return false;
    if (!gradeIsActive(c.effects.grade)) return false;
    if (adjustAppliesToTrack(c, vTrack, tracks)) return true;
    // Its own track is empty here → act on whatever video is showing.
    return !scopeTrackHasVideoAt(clips, tracks, c.adjustTrackId!, t);
  });
}

/** The grade (raw stored object) that applies to `videoClip` at time t. */
export function resolveGradeAt(
  clips: TimelineClip[],
  tracks: Track[],
  videoClip: TimelineClip,
  t: number,
): ColorGrade | null {
  const layers = adjustLayersAt(clips, tracks, videoClip, t);
  const scoped = layers.filter((c) => isScoped(c, tracks));
  const pick = scoped[scoped.length - 1] || layers[layers.length - 1];
  if (pick?.effects.grade) return pick.effects.grade;
  const own = videoClip.effects.grade;
  return own && gradeIsActive(own) ? own : null;
}

export interface GradeSpan {
  /** Timeline seconds */
  start: number;
  end: number;
  grade: ColorGrade;
}

/** Split a video clip's time range into spans that share one grade. */
export function gradeSpansFor(clips: TimelineClip[], tracks: Track[], videoClip: TimelineClip): GradeSpan[] {
  const a = videoClip.start;
  const b = videoClip.start + videoClip.duration;
  const cuts = new Set<number>([a, b]);
  for (const c of clips) {
    // Adjustment ends, and video clip ends (a scoped layer switches between
    // "its track" and "what's showing" where its track's clips start / stop).
    if (!isAdjustClip(c) && c.trackKind !== "video") continue;
    for (const x of [c.start, c.start + c.duration]) if (x > a && x < b) cuts.add(x);
  }
  const sorted = [...cuts].sort((x, y) => x - y);
  const spans: GradeSpan[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const s = sorted[i];
    const e = sorted[i + 1];
    if (e - s < 1e-4) continue;
    const grade = resolveGradeAt(clips, tracks, videoClip, (s + e) / 2);
    if (!grade) continue;
    const last = spans[spans.length - 1];
    if (last && last.grade === grade && Math.abs(last.end - s) < 1e-6) last.end = e;
    else spans.push({ start: s, end: e, grade });
  }
  return spans;
}

/**
 * The adjustment clip a video clip's Adjust tab should edit: a layer scoped to
 * its track that is under the playhead, else one overlapping the clip.
 */
export function findScopedAdjustFor(
  clips: TimelineClip[],
  tracks: Track[],
  videoClip: TimelineClip,
  playhead: number,
): TimelineClip | null {
  const vTrack = trackOf(tracks, videoClip.trackIndex);
  if (!vTrack) return null;
  const mine = clips.filter((c) => isAdjustClip(c) && c.adjustTrackId === vTrack.id);
  const cs = videoClip.start;
  const ce = videoClip.start + videoClip.duration;
  const overlaps = mine.filter((c) => c.start < ce && c.start + c.duration > cs);
  const t = playhead >= cs && playhead < ce ? playhead : cs + videoClip.duration / 2;
  const underPlayhead = overlaps.filter((c) => t >= c.start && t < c.start + c.duration);
  return underPlayhead[underPlayhead.length - 1] || overlaps[overlaps.length - 1] || null;
}

/** Short label for an adjustment clip on the timeline. */
export function adjustLabel(adj: TimelineClip, tracks: Track[]): string {
  const scope = adj.adjustTrackId ? tracks.find((t) => t.id === adj.adjustTrackId) : undefined;
  return scope ? `Adjust · ${scope.name}` : "Adjustment";
}
