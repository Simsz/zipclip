import type { CutRange, TransitionType } from "../types/project";

export interface KeptSegment {
  start: number;
  end: number;
  duration: number;
  transitionAfter: TransitionType;
  transitionAfterSec: number;
  cutAfterEnd: number;
}

export function getKeptSegments(
  trimIn: number,
  trimOut: number,
  cuts: CutRange[]
): KeptSegment[] {
  const tIn = Math.max(0, trimIn);
  const tOut = Math.max(tIn, trimOut);

  const valid = cuts
    .map((c) => ({
      ...c,
      start: Math.max(tIn, Math.min(tOut, c.start)),
      end: Math.max(tIn, Math.min(tOut, c.end)),
    }))
    .filter((c) => c.end - c.start > 0.04)
    .sort((a, b) => a.start - b.start);

  const merged: typeof valid = [];
  for (const c of valid) {
    const last = merged[merged.length - 1];
    if (last && c.start <= last.end + 0.02) {
      if (c.end > last.end) {
        last.end = c.end;
        last.transition = c.transition;
        last.transitionMs = c.transitionMs;
      }
    } else {
      merged.push({ ...c });
    }
  }

  const segments: KeptSegment[] = [];
  let cursor = tIn;
  for (const c of merged) {
    if (c.start - cursor > 0.04) {
      segments.push({
        start: cursor,
        end: c.start,
        duration: c.start - cursor,
        transitionAfter: c.transition,
        transitionAfterSec: c.transitionMs / 1000,
        cutAfterEnd: c.end,
      });
    }
    cursor = Math.max(cursor, c.end);
  }
  if (tOut - cursor > 0.04) {
    segments.push({
      start: cursor,
      end: tOut,
      duration: tOut - cursor,
      transitionAfter: "hard",
      transitionAfterSec: 0,
      cutAfterEnd: tOut,
    });
  }

  return segments;
}

export function getEffectiveDuration(
  trimIn: number,
  trimOut: number,
  cuts: CutRange[]
): number {
  const segs = getKeptSegments(trimIn, trimOut, cuts);
  return segs.reduce((acc, s) => acc + s.duration, 0);
}

/** Map raw source timestamp into edited clip time [0..effectiveDuration] */
export function sourceToEditedTime(
  sourceTime: number,
  trimIn: number,
  trimOut: number,
  cuts: CutRange[]
): number {
  const segs = getKeptSegments(trimIn, trimOut, cuts);
  let acc = 0;
  for (const seg of segs) {
    if (sourceTime <= seg.start) return acc;
    if (sourceTime <= seg.end) return acc + (sourceTime - seg.start);
    acc += seg.duration;
  }
  return acc;
}

/** Map edited clip time back to raw source timestamp */
export function editedToSourceTime(
  editedTime: number,
  trimIn: number,
  trimOut: number,
  cuts: CutRange[]
): number {
  const segs = getKeptSegments(trimIn, trimOut, cuts);
  if (segs.length === 0) return trimIn;
  let remaining = Math.max(0, editedTime);
  for (const seg of segs) {
    if (remaining <= seg.duration) {
      return seg.start + remaining;
    }
    remaining -= seg.duration;
  }
  return segs[segs.length - 1].end;
}

/**
 * Skip to last 4 seconds of the trimmed & cut-filtered clip!
 */
export function getSkipToEndTime(
  trimIn: number,
  trimOut: number,
  cuts: CutRange[]
): number {
  const eff = getEffectiveDuration(trimIn, trimOut, cuts);
  const targetEdited = Math.max(0, eff - 4.0);
  return editedToSourceTime(targetEdited, trimIn, trimOut, cuts);
}

export function formatTimecode(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  const wholeSecs = Math.floor(rem);
  const tenths = Math.floor((rem - wholeSecs) * 10);
  return `${String(mins).padStart(2, "0")}:${String(wholeSecs).padStart(2, "0")}.${tenths}`;
}

export function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / Math.pow(1024, idx);
  return `${val.toFixed(idx >= 2 ? 2 : 0)} ${units[idx]}`;
}
