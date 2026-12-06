/**
 * ACP session updates -> `context.progress({ status })` (architecture.md
 * section 7).
 *
 * `Tool.Metadata` is `Record<string, any>` but only `status` is documented in
 * @opencode/plugin@2.4.1, so this module sends exactly `{ status }` and nothing
 * else. Vibe streams hundreds of chunks per turn, so the reporter is throttled:
 *
 * - the first status, any phase change (start -> tool -> plan -> final) and the
 *   final status are emitted immediately;
 * - within one phase at most one call leaves per `minIntervalMs` window; the
 *   newest candidate is flushed by a trailing unref'd timer;
 * - identical consecutive statuses are dropped, so a burst cannot flood the UI.
 *
 * The cheap drop checks (repeat of the newest deferred raw text, throttle and
 * phase window) run before any string work: a chunk's status line is collapsed
 * and capped only when it is actually about to be sent or flushed. The sequence
 * of `progress` calls is the same as when every chunk was normalised up front.
 *
 * Every status string is Vibe-authored data: it is collapsed to one line and
 * capped, and it is never interpreted. `agent_thought_chunk` never
 * contributes text: it offers the neutral "Reasoning" indicator only (DoD 16,
 * GLOBAL -- no reasoning content is read, capped or displayed).
 */

import type { SessionUpdateEvent } from "opencode-acp-client/vibe";
import type { DelegateStatus } from "./result.js";
import { nodeTimers, type Timers } from "./timers.js";

/** Throttle window; the locked range is 100-250 ms. */
export const DEFAULT_PROGRESS_INTERVAL_MS = 150;
/** Hard cap for one status line. */
export const MAX_STATUS_CHARS = 120;

export interface ProgressUpdate {
  readonly status: string;
}

/** The `context.progress` surface; the real one returns a promise. */
export interface ProgressSink {
  progress(update: ProgressUpdate): Promise<void> | void;
}

export interface ProgressOptions {
  readonly minIntervalMs?: number;
  readonly maxStatusChars?: number;
  readonly now?: () => number;
  readonly timers?: Timers;
}

export interface ProgressReporter {
  /** Maps one ACP update onto a throttled status line. */
  emitProgress(event: SessionUpdateEvent): void;
  /** A local milestone (start, session ready, permission pending). */
  note(phase: string, text: string): void;
  /** Emits the final status immediately, even if it repeats the last one. */
  finish(status: DelegateStatus): void;
}

interface Candidate {
  readonly phase: string;
  /** Raw Vibe-authored text; normalised only when the status is sent. */
  readonly text: string;
}

export function createProgressReporter(
  sink: ProgressSink,
  options: ProgressOptions = {},
): ProgressReporter {
  const minIntervalMs = positiveOr(options.minIntervalMs, DEFAULT_PROGRESS_INTERVAL_MS);
  const maxChars = positiveOr(options.maxStatusChars, MAX_STATUS_CHARS);
  const now = options.now ?? ((): number => Date.now());
  const timers = options.timers ?? nodeTimers;

  let lastPhase: string | null = null;
  let lastStatus: string | null = null;
  let lastSentAt: number | null = null;
  let pending: Candidate | null = null;
  let timer: unknown = null;
  /**
   * Newest raw text that was deferred or dropped, i.e. whose status is fully
   * accounted for by the current state. Re-offering it inside the same window
   * cannot change anything, so it is skipped before any normalisation.
   */
  let recent: Candidate | null = null;

  const send = (phase: string, status: string, force = false): void => {
    if (!force && (status.length === 0 || status === lastStatus)) return;
    if (timer !== null) {
      timers.clear(timer);
      timer = null;
    }
    pending = null;
    recent = null;
    lastPhase = phase;
    lastStatus = status;
    lastSentAt = now();
    try {
      void Promise.resolve(sink.progress({ status })).catch(() => undefined);
    } catch {
      // A throwing or rejected progress call must never abort the delegation.
    }
  };

  const offer = (phase: string, text: string): void => {
    const timestamp = now();
    const elapsed = lastSentAt === null ? Infinity : timestamp - lastSentAt;
    if (lastPhase !== phase || elapsed >= minIntervalMs) {
      // An immediate send needs the status, so it is normalised exactly once.
      send(phase, oneLine(text, maxChars));
      // Whether that left or was dropped, repeating the same raw text cannot
      // change the next decision while the phase and the window stay put.
      recent = { phase, text };
      return;
    }
    // Deferred: the newest candidate of the window wins, so an immediate repeat
    // of it (same phase, still inside the window, no send in between) is a no-op.
    if (recent !== null && recent.phase === phase && recent.text === text) return;
    // The status would be dropped at flush time; skip it here so that a dropped
    // candidate never displaces one that is still worth sending.
    if (wouldDrop(text, lastStatus, maxChars)) {
      recent = { phase, text };
      return;
    }
    pending = { phase, text };
    recent = { phase, text };
    if (timer !== null) return;
    timer = timers.set(() => {
      timer = null;
      const queued = pending;
      pending = null;
      if (queued !== null) send(queued.phase, oneLine(queued.text, maxChars));
    }, minIntervalMs - elapsed);
  };

  return {
    emitProgress(event: SessionUpdateEvent): void {
      const update = event.update;
      switch (update.sessionUpdate) {
        case "agent_message_chunk": {
          const text = chunkText(update.content);
          if (text !== null) offer("text", `Vibe: ${text}`);
          return;
        }
        case "agent_thought_chunk": {
          // DoD 16 (GLOBAL): thought content is never read, capped or shown.
          // Only a neutral indicator leaves this case, so no reasoning text can
          // reach the UI through a status line.
          offer("reasoning", "Reasoning");
          return;
        }
        case "tool_call": {
          const kind = typeof update.kind === "string" ? update.kind : "tool";
          offer("tool", `${kind}: ${update.title}`);
          return;
        }
        case "tool_call_update": {
          const parts: string[] = ["tool"];
          if (typeof update.title === "string" && update.title.length > 0) {
            parts.push(update.title);
          }
          if (typeof update.kind === "string") parts.push(`(${update.kind})`);
          if (typeof update.status === "string") parts.push(update.status);
          offer("tool", parts.join(" "));
          return;
        }
        case "plan": {
          offer("plan", planLine(update.entries));
          return;
        }
        case "usage_update": {
          offer("usage", usageLine(update.used, update.size));
          return;
        }
        case "notice": {
          const severity = typeof update.severity === "string" ? update.severity : "info";
          offer("notice", `${severity}: ${update.title}`);
          return;
        }
        default:
          // Unknown/unsupported updates carry no documented status mapping.
          return;
      }
    },

    note(phase: string, text: string): void {
      offer(phase, text);
    },

    finish(status: DelegateStatus): void {
      send("final", oneLine(`Vibe ${status}`, maxChars), true);
    },
  };
}

function chunkText(content: unknown): string | null {
  if (typeof content !== "object" || content === null) return null;
  const record = content as Record<string, unknown>;
  if (record["type"] !== "text") return null;
  const text = record["text"];
  return typeof text === "string" && text.trim().length > 0 ? text : null;
}

function planLine(entries: unknown): string {
  if (!Array.isArray(entries)) return "plan updated";
  let done = 0;
  let active: string | null = null;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const status = record["status"];
    if (status === "completed") done += 1;
    if (status === "in_progress" && active === null) {
      const content = record["content"];
      if (typeof content === "string") active = content;
    }
  }
  const base = `plan: ${entries.length} entries, ${done} done`;
  return active === null ? base : `${base} - ${active}`;
}

function usageLine(used: unknown, size: unknown): string {
  if (typeof used !== "number" || typeof size !== "number" || size <= 0) {
    return "context update";
  }
  const percent = Math.round((used / size) * 100);
  return `ctx ${used}/${size} (${percent}%)`;
}

/** Collapses to a single capped line; control characters never reach the UI. */
function oneLine(text: string, maxChars: number): string {
  const collapsed = text
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncate(collapsed, maxChars);
}

/**
 * True when `oneLine(text, maxChars)` is one of the two statuses a send drops:
 * the empty line or a repeat of `lastStatus`. Every check here is a necessary
 * condition of that equality, and a surviving candidate is still compared with
 * the real `oneLine`, so this filter can only save work -- it never changes
 * which statuses leave.
 */
function wouldDrop(text: string, lastStatus: string | null, maxChars: number): boolean {
  const length = collapsedLength(text);
  if (length === 0) return true;
  if (lastStatus === null) return false;
  const exact = (): boolean => oneLine(text, maxChars) === lastStatus;
  const truncated = length > maxChars;
  // A cap of three or less makes `truncate` slice from the end of the line, so
  // the length reasoning below does not hold and only the exact line will do.
  if (truncated && maxChars <= 3) return exact();
  const plausible = truncated
    ? lastStatus.length === maxChars || lastStatus.length === maxChars - 1
    : lastStatus.length === length;
  if (!plausible) return false;
  return exact();
}

/** Length of `oneLine`'s collapsed line, measured without allocating it. */
function collapsedLength(text: string): number {
  let characters = 0;
  let words = 1;
  let inWord = false;
  for (let index = 0; index < text.length; index += 1) {
    if (isSeparator(text.charCodeAt(index))) {
      inWord = false;
      continue;
    }
    characters += 1;
    if (!inWord) {
      inWord = true;
      words += 1;
    }
  }
  // Words are joined by one space each; no word at all collapses to nothing.
  return characters === 0 ? 0 : characters + words - 2;
}

/**
 * Exactly the characters `oneLine` folds: the C0/C1 control range plus the
 * ECMAScript `\s` set (which includes `\u00a0`, the Zs group and `\ufeff`).
 */
function isSeparator(code: number): boolean {
  return (
    code <= 0x20 ||
    (code >= 0x7f && code <= 0xa0) ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars - 3;
  // Never split a surrogate pair.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}...`;
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}
