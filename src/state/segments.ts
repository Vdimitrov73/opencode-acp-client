/**
 * Pure segment helpers for the state reducer (docs/architecture.md 8).
 *
 * Everything here is a pure function over immutable segment arrays: no I/O, no
 * clock, no imports outside `diff` (which is pure computation).
 */

import { diffLines } from "diff";
import type {
  ReasoningSegment,
  Segment,
  TextSegment,
} from "../core/index.js";

/** Hard cap for streamed text held in a segment. */
export const MAX_TEXT_CHARS = 100_000;
/** Hard cap for a tool output excerpt. */
export const MAX_OUTPUT_CHARS = 8_000;

/** Replace a segment with the same id in place (order preserved) or append it. */
export function upsertSegment(
  segments: readonly Segment[],
  next: Segment,
): readonly Segment[] {
  const index = segments.findIndex((segment) => segment.id === next.id);
  if (index === -1) {
    return [...segments, next];
  }
  const copy = segments.slice();
  copy[index] = next;
  return copy;
}

export function removeSegments(
  segments: readonly Segment[],
  predicate: (segment: Segment) => boolean,
): readonly Segment[] {
  return segments.filter((segment) => !predicate(segment));
}

export interface CappedText {
  readonly text: string;
  readonly truncated: boolean;
}

/** Cap a string on a character boundary and mark it when anything was cut. */
export function capText(text: string, maxChars = MAX_TEXT_CHARS): CappedText {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return { text: `${text.slice(0, maxChars)}\n[truncated]`, truncated: true };
}

export function capExcerpt(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n[truncated]`;
}

/**
 * Append a delta to the text segment with `id`, creating it on first sight.
 * Deltas are appended in arrival order; the id stays stable per messageId.
 */
export function appendTextSegment(
  segments: readonly Segment[],
  id: string,
  delta: string,
  maxChars = MAX_TEXT_CHARS,
): readonly Segment[] {
  const existing = segments.find(
    (segment): segment is TextSegment =>
      segment.id === id && segment.kind === "text",
  );
  if (existing !== undefined) {
    const capped = capText(existing.text + delta, maxChars);
    return upsertSegment(segments, {
      ...existing,
      text: capped.text,
      truncated: existing.truncated || capped.truncated,
    });
  }
  const capped = capText(delta, maxChars);
  const fresh: TextSegment = {
    id,
    kind: "text",
    finalized: false,
    text: capped.text,
    truncated: capped.truncated,
  };
  return [...segments, fresh];
}

export function appendReasoningSegment(
  segments: readonly Segment[],
  id: string,
  delta: string,
  maxChars = MAX_TEXT_CHARS,
): readonly Segment[] {
  const existing = segments.find(
    (segment): segment is ReasoningSegment =>
      segment.id === id && segment.kind === "reasoning",
  );
  if (existing !== undefined) {
    const capped = capText(existing.text + delta, maxChars);
    return upsertSegment(segments, { ...existing, text: capped.text });
  }
  const capped = capText(delta, maxChars);
  return [
    ...segments,
    { id, kind: "reasoning", finalized: false, text: capped.text },
  ];
}

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * 32-bit FNV-1a over UTF-16 code units (plan 20261206-plugin-perf-fixes, S3).
 *
 * Why this hash: one forward pass, no allocation, no dependency, and
 * deterministic everywhere (`Math.imul` keeps the multiply in 32-bit integer
 * math, so the value does not depend on the platform or the engine).
 *
 * Collision behaviour: different texts can share a 32-bit hash. The hash is
 * only a pre-filter for "is this the same text"; `sameText` still requires
 * exact string equality, which is the only authority. A collision therefore
 * costs one extra comparison and can never skip counting for a changed text.
 */
export function hashText(text: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/**
 * True only when both sides hold the same text, cheapest test first: length,
 * then a 32-bit hash pre-filter, then exact string equality. A same-length pair
 * of different texts is usually rejected without the full comparison, and a
 * hash collision only adds work.
 */
export function sameText(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  if (left.length === 0) return true;
  if (hashText(left) !== hashText(right)) return false;
  return left === right;
}

/**
 * Line-level added/removed counts for a diff tool-call content block.
 *
 * An unchanged pair (the common case for an edit tool that re-sends one
 * cumulative diff per update) returns 0/0 without running the Myers diff;
 * `sameText` proves the texts are identical before the counting is skipped.
 */
export function countChangedLines(
  oldText: string | null,
  newText: string,
): { readonly added: number; readonly removed: number } {
  if (oldText === null || oldText.length === 0) {
    return { added: newText.length === 0 ? 0 : newText.split("\n").length, removed: 0 };
  }
  if (sameText(oldText, newText)) {
    return { added: 0, removed: 0 };
  }
  let added = 0;
  let removed = 0;
  for (const change of diffLines(oldText, newText)) {
    if (change.added) {
      added += change.count;
    } else if (change.removed) {
      removed += change.count;
    }
  }
  return { added, removed };
}
