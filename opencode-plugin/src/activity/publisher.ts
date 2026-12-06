/**
 * Throttled FIFO publisher (plan 20261125-vibe-live-activity, architecture.md
 * rev 2 section 8; research/security-testing.md section 1.7).
 *
 * Rules:
 * - assistant text is coalesced over a 50-100 ms window (default 75 ms) with an
 *   unref'd trailing flush;
 * - usage updates are last-wins inside the same window;
 * - consecutive identical `reasoning_activity` markers collapse;
 * - lifecycle, tool, permission, assistant_completed and error/warning events
 *   are immediate and FLUSH the pending window first, so the final assistant
 *   text always precedes a terminal event;
 * - one global FIFO queue preserves cross-invocation call order for buffered
 *   groups; only adjacent text of the same invocation merges;
 * - `emit` rejections are caught and reported, never propagated: a schema
 *   rejection on the bus cannot break the tool call.
 */

import { sanitizeActivityText } from "./sanitize.js";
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
  text: string;
}

interface PendingUsage {
  kind: "usage";
  event: WireActivityEvent & { readonly type: "usage_updated" };
}

type PendingItem = PendingText | PendingUsage;

/**
 * Re-redacts the merged text of a coalesced group (P07 finding F1). Each delta
 * was sanitized on its own at store append, so a secret split across two chunks
 * ("sk-" + "abcdefgh12") is only visible in the concatenation.
 *
 * The cap is passed as the current length on purpose: only redaction is needed
 * here, and the merged-delta `MAX_TEXT` cap is a separate recorded follow-up
 * (F3), so this pass must never truncate.
 */
function withRedactedText(item: PendingItem): WireActivityEvent {
  if (item.kind !== "text") return item.event;
  const delta = sanitizeActivityText(item.text, item.text.length);
  if (delta === item.text) return item.event;
  const merged: WireActivityEvent & { readonly delta: string } = {
    ...item.event,
    delta,
  };
  return merged;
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
        // Immediate: buffered text/usage of every invocation goes first.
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
      for (const item of items) this.emit(withRedactedText(item));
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
      last.text += event.delta;
      last.event = { ...event, delta: last.text };
    } else {
      items.push({ kind: "text", event, text: event.delta });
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
