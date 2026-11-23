/**
 * Bounded audit lists for unknown session updates and state errors
 * (docs/architecture.md 7.4, 8 invariant 5).
 *
 * Unknown data is never silently dropped: the reducer calls these helpers so a
 * future SDK/bridge variant cannot crash the UI or vanish without a trace.
 */

import type { ErrorSegment, UnknownUpdateRecord } from "../core/index.js";

export const MAX_UNKNOWN_UPDATES = 100;
export const MAX_STATE_ERRORS = 100;

function capTail<T>(list: readonly T[], item: T, max: number): readonly T[] {
  const next = [...list, item];
  if (next.length <= max) {
    return next;
  }
  return next.slice(next.length - max);
}

export function addUnknownRecord(
  list: readonly UnknownUpdateRecord[],
  record: UnknownUpdateRecord,
  max = MAX_UNKNOWN_UPDATES,
): readonly UnknownUpdateRecord[] {
  return capTail(list, record, max);
}

export function addErrorSegment(
  list: readonly ErrorSegment[],
  segment: ErrorSegment,
  max = MAX_STATE_ERRORS,
): readonly ErrorSegment[] {
  return capTail(list, segment, max);
}
