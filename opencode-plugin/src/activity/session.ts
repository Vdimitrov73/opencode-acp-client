/**
 * Per-invocation activity wiring (plan 20261125-vibe-live-activity,
 * architecture.md rev 2 section 7.5).
 *
 * One instance per `delegate_to_mistral_vibe` call. It owns the store record
 * lifecycle for that invocation -- begin, live status transitions, terminal
 * close -- and hands store-tagged (sanitized, seq-assigned) events to the
 * publisher. Nothing here touches the RPC registration, the filesystem, timers
 * or the ACP layer: the store is the only source of tags and ordering.
 *
 * The facade mints `invocationId` inside `createVibeAgent` and can start
 * emitting before that promise resolves (`invocation_started` fires first), so
 * the record is created lazily from the first event's own `invocationId`
 * instead of from an agent handed back later.
 */

import type { ActivityEvent } from "opencode-acp-client/vibe";
import type { ActivityStore, WireActivityEvent } from "./store.js";

/** The publisher surface this module needs (structurally `ActivityPublisher`). */
export interface ActivityPublisherSink {
  publish(event: WireActivityEvent): void;
  flush(): void;
}

/** The terminal outcome the tool result reports, as a store-closing event. */
export type InvocationTerminalOutcome =
  | { readonly status: "completed"; readonly stopReason: string }
  | { readonly status: "cancelled" }
  | { readonly status: "failed"; readonly message: string };

export interface InvocationActivityOptions {
  readonly store: ActivityStore;
  readonly publisher: ActivityPublisherSink;
  /** The tool context's `sessionID`: the OpenCode session being served. */
  readonly opencodeSessionID: string;
  readonly now?: () => number;
}

export interface InvocationActivity {
  /** Passed to `createVibeAgent` as `onActivity`. */
  onActivity(event: ActivityEvent): void;
  /** The facade-minted id, once the first event has arrived. */
  readonly invocationId: string | null;
  /** Cancellation initiated: the live status becomes `cancelling`. */
  cancelling(): void;
  /** Publishes the terminal event that closes the store record. */
  finish(outcome: InvocationTerminalOutcome): void;
  /** Idempotent teardown; no record is left open and nothing stays buffered. */
  dispose(): void;
}

/** Sentinel used when the host session id is somehow empty (schema minLength). */
export const UNKNOWN_HOST_SESSION = "unknown";

/** Event types that settle an invocation (the store closes on each of them). */
const TERMINAL_TYPES: ReadonlySet<ActivityEvent["type"]> = new Set([
  "completed",
  "cancelled",
  "failed",
  "process_exited",
]);

export function createInvocationActivity(
  options: InvocationActivityOptions,
): InvocationActivity {
  const { store, publisher } = options;
  const now = options.now ?? ((): number => Date.now());
  // The summary schema requires opencodeSessionID.minLength 1; an empty tool
  // context value would otherwise make every method output invalid.
  const hostSessionID =
    options.opencodeSessionID.length > 0
      ? options.opencodeSessionID
      : UNKNOWN_HOST_SESSION;

  let invocationId: string | null = null;
  let settled = false;
  let disposed = false;

  /** A swept record reads as closed: there is nothing left to close. */
  const isClosed = (id: string): boolean =>
    store.snapshot(id)?.invocation.closed ?? true;

  const publish = (event: ActivityEvent): void => {
    const wire = store.append(event.invocationId, event);
    // A null append means unknown or already-closed: seq is assigned by the
    // store before the publisher sees the event, so dropping here loses nothing.
    if (wire !== null) publisher.publish(wire);
  };

  return {
    get invocationId(): string | null {
      return invocationId;
    },

    onActivity(event: ActivityEvent): void {
      if (disposed) return;
      if (invocationId === null) {
        invocationId = event.invocationId;
        store.begin({ invocationId, opencodeSessionID: hostSessionID });
      }
      publish(event);
      if (TERMINAL_TYPES.has(event.type)) settled = true;
    },

    cancelling(): void {
      if (disposed || invocationId === null) return;
      // A status the client reads from listInvocations/getSnapshot; there is no
      // `cancelling` activity event type in the locked union.
      store.setStatus(invocationId, "cancelling");
    },

    finish(outcome: InvocationTerminalOutcome): void {
      const id = invocationId;
      if (disposed || settled || id === null) return;
      settled = true;
      // The facade already emitted a terminal event for a normal turn; only a
      // path without one (create/session failure) needs this synthesized close.
      if (isClosed(id)) return;
      publish(terminalEvent(id, outcome, now()));
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      const id = invocationId;
      if (id !== null && !isClosed(id)) {
        // A throw before any terminal outcome must not leave a record that
        // reads `running` forever: active invocations are never swept.
        store.close(id, "failed");
      }
      publisher.flush();
    },
  };
}

function terminalEvent(
  invocationId: string,
  outcome: InvocationTerminalOutcome,
  at: number,
): ActivityEvent {
  switch (outcome.status) {
    case "completed":
      return { invocationId, at, type: "completed", stopReason: outcome.stopReason };
    case "cancelled":
      return { invocationId, at, type: "cancelled" };
    case "failed":
      return { invocationId, at, type: "failed", message: outcome.message };
  }
}
