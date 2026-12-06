/**
 * Throttled FIFO publisher (plan 20261125-vibe-live-activity, architecture.md
 * rev 2 section 8; research/security-testing.md section 1.7).
 *
 * Rules:
 * - assistant text is coalesced over a 50-100 ms window (default 75 ms) with an
 *   unref'd trailing flush; the deltas accumulate as an array and are joined
 *   once at flush (plan 20261206-plugin-perf-followups F5), so merging is
 *   linear in the number of chunks instead of quadratic;
 * - usage updates are last-wins inside the same window;
 * - consecutive `tool_updated` events of the same (invocationId, toolCallId)
 *   are last-wins inside the same window (F4b); a different toolCallId is a
 *   separate FIFO entry, so the panel still sees every call's progress;
 * - consecutive identical `reasoning_activity` markers collapse;
 * - lifecycle, tool start/completion/failure, permission, assistant_completed
 *   and error/warning events are immediate and FLUSH the pending window first,
 *   so buffered text, usage and tool progress always precede them;
 * - the merged assistant delta is re-redacted on the FULL merged text and only
 *   then re-capped to the wire `MAX_TEXT` (F3): capping first could split a
 *   secret across the cut, and an uncapped delta would be rejected by the host;
 * - one global FIFO queue preserves cross-invocation call order for buffered
 *   groups; only adjacent text of the same invocation merges;
 * - `emit` rejections are caught and reported, never propagated: a schema
 *   rejection on the bus cannot break the tool call.
 */

import {
  LAYER2_CAPS,
  sanitizeActivityText,
  truncateSurrogateSafe,
} from "./sanitize.js";
import type { WireActivityEvent } from "./store.js";
import { nodeTimers, type Timers } from "../timers.js";

/** Inside the locked 50-100 ms window. */
export const DEFAULT_COALESCE_MS = 75;

const TERMINAL_TYPES: ReadonlySet<WireActivityEvent["type"]> = new Set([
  "completed",
  "cancelled",
  "failed",
  "process_exited",
]);

export interface ActivityPublisherOptions {
  /** `registration.events.emit("activity", ...)` bound to the event name. */
  readonly emit: (event: WireActivityEvent) => void | Promise<void>;
  readonly timers?: Timers;
  readonly coalesceMs?: number;
  /** Called for every rejected or thrown emit; never rethrows. */
  readonly onEmitError?: (error: unknown, event: WireActivityEvent) => void;
}

interface PendingText {
  kind: "text";
  /** Latest wire event of the group; carries the last store-assigned seq. */
  event: WireActivityEvent & { readonly delta: string };
  /** Raw deltas in arrival order; joined once at flush. */
  readonly chunks: string[];
}

interface PendingUsage {
  kind: "usage";
  event: WireActivityEvent & { readonly type: "usage_updated" };
}

interface PendingTool {
  kind: "tool";
  /** Group key: only consecutive updates of this call merge. */
  readonly toolCallId: string;
  /** Latest payload of the group; earlier ones are dropped (last-wins). */
  event: WireActivityEvent & { readonly type: "tool_updated" };
}

type PendingItem = PendingText | PendingUsage | PendingTool;

/**
 * The one event a buffered group contributes to the broadcast (P07 finding F1
 * and follow-up F3).
 *
 * Order is security-critical: each delta was sanitized on its own at store
 * append, so a secret split across two chunks ("sk-" + "abcdefgh12") is only
 * visible in the concatenation. The FULL merged text is therefore redacted
 * first; only the redacted result is capped, because a cap applied first could
 * put the cut in the middle of the secret and leave both halves in the output.
 */
function flushEvent(item: PendingItem): WireActivityEvent {
  if (item.kind !== "text") return item.event;
  const merged =
    item.chunks.length === 1 ? (item.chunks[0] ?? "") : item.chunks.join("");
  const redacted = sanitizeActivityText(merged, merged.length);
  const delta = truncateSurrogateSafe(redacted, LAYER2_CAPS.text);
  if (delta === item.event.delta) return item.event;
  const capped: WireActivityEvent & { readonly delta: string } = {
    ...item.event,
    delta,
  };
  return capped;
}

export class ActivityPublisher {
  private readonly emitFn: (event: WireActivityEvent) => void | Promise<void>;
  private readonly timers: Timers;
  private readonly coalesceMs: number;
  private readonly onEmitError:
    | ((error: unknown, event: WireActivityEvent) => void)
    | undefined;
  private readonly pending = new Map<string, PendingItem[]>();
  private readonly order: string[] = [];
  private readonly reasoning = new Map<string, boolean>();
  private timer: unknown = null;
  private disposed = false;

  constructor(options: ActivityPublisherOptions) {
    this.emitFn = options.emit;
    this.timers = options.timers ?? nodeTimers;
    this.coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
    this.onEmitError = options.onEmitError;
  }

  /** Enqueues one store-tagged event; never throws. */
  publish(event: WireActivityEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case "assistant_chunk":
        this.bufferText(event);
        return;
      case "tool_updated":
        this.bufferTool(event);
        return;
      case "usage_updated":
        this.bufferUsage(event);
        return;
      case "reasoning_activity": {
        if (this.reasoning.get(event.invocationId) === event.active) return;
        this.flush();
        this.reasoning.set(event.invocationId, event.active);
        this.emit(event);
        return;
      }
      default: {
        // Immediate: buffered text/usage/tool groups of every invocation go
        // first, so buffered tool progress stays ahead of a terminal event.
        this.flush();
        if (TERMINAL_TYPES.has(event.type)) {
          this.reasoning.delete(event.invocationId);
        }
        this.emit(event);
      }
    }
  }

  /** Emits every buffered group now, in FIFO order, and clears the timer. */
  flush(): void {
    this.cancelTimer();
    if (this.order.length === 0) return;
    for (const invocationId of this.order.splice(0)) {
      const items = this.pending.get(invocationId);
      this.pending.delete(invocationId);
      if (items === undefined) continue;
      for (const item of items) this.emit(flushEvent(item));
    }
  }

  /**
   * Flushes, stops the timer and ignores later publishes. Setup cleanup calls
   * this after the terminal event so nothing is lost and nothing is emitted
   * after unload (a disposed registration would still emit - research/rpc.md
   * (e), so the plugin also stops calling it).
   */
  dispose(): void {
    this.flush();
    this.disposed = true;
  }

  private bufferText(
    event: WireActivityEvent & { readonly type: "assistant_chunk" },
  ): void {
    const items = this.pendingFor(event.invocationId);
    const last = items[items.length - 1];
    if (last !== undefined && last.kind === "text") {
      last.chunks.push(event.delta);
      last.event = event;
    } else {
      items.push({ kind: "text", event, chunks: [event.delta] });
    }
    this.schedule();
  }

  private bufferTool(
    event: WireActivityEvent & { readonly type: "tool_updated" },
  ): void {
    const items = this.pendingFor(event.invocationId);
    const last = items[items.length - 1];
    if (
      last !== undefined &&
      last.kind === "tool" &&
      last.toolCallId === event.toolCallId
    ) {
      // Same call, still inside the window: only the newest payload matters.
      last.event = event;
    } else {
      items.push({ kind: "tool", toolCallId: event.toolCallId, event });
    }
    this.schedule();
  }

  private bufferUsage(
    event: WireActivityEvent & { readonly type: "usage_updated" },
  ): void {
    const items = this.pendingFor(event.invocationId);
    const index = items.findIndex((item) => item.kind === "usage");
    if (index >= 0) {
      items[index] = { kind: "usage", event };
    } else {
      items.push({ kind: "usage", event });
    }
    this.schedule();
  }

  private pendingFor(invocationId: string): PendingItem[] {
    const existing = this.pending.get(invocationId);
    if (existing !== undefined) return existing;
    const created: PendingItem[] = [];
    this.pending.set(invocationId, created);
    this.order.push(invocationId);
    return created;
  }

  private schedule(): void {
    if (this.disposed || this.timer !== null) return;
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.flush();
    }, this.coalesceMs);
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.timers.clear(this.timer);
    this.timer = null;
  }

  private emit(event: WireActivityEvent): void {
    try {
      const result = this.emitFn(event);
      if (result !== undefined) {
        void Promise.resolve(result).catch((error: unknown) => {
          this.reportError(error, event);
        });
      }
    } catch (error) {
      this.reportError(error, event);
    }
  }

  private reportError(error: unknown, event: WireActivityEvent): void {
    this.onEmitError?.(error, event);
  }
}
