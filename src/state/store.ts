/**
 * State store (component 8, docs/architecture.md 7.4): a thin, pure shell
 * around the reducer in `reducer.ts`.
 *
 * The store owns the current immutable `ViewState`, a monotonic id sequence and
 * a deterministic clock injection. It performs no I/O: the ACP client and
 * session manager push updates in, consumers subscribe.
 */

import type {
  ConnectionStatus,
  StopReason,
  Unsubscribe,
  Usage,
  ViewState,
} from "../core/index.js";
import {
  DEFAULT_MAX_FINALIZED_MESSAGES,
  cancelTurnState,
  finishTurnState,
  initialViewState,
  recordError,
  recordUnknown,
  reduceSessionUpdate,
  setConnectionState,
  setSessionInfoState,
  type ReduceOptions,
} from "./reducer.js";
import { MAX_TEXT_CHARS } from "./segments.js";
import { MAX_UNKNOWN_UPDATES } from "./unknown.js";

export interface CreateStateStoreOptions {
  /** Bootstrap project directory shown before a session is opened. */
  readonly projectDir?: string;
  /** Injected clock; defaults to Date.now(). */
  readonly now?: () => number;
  readonly maxTextChars?: number;
  readonly maxFinalizedMessages?: number;
  readonly maxUnknownUpdates?: number;
}

export interface StateStore {
  /** Snapshot for `useSyncExternalStore`; same reference until it changes. */
  readonly state: ViewState;
  getState(): ViewState;
  /**
   * Apply one `session/update` payload. Takes `unknown` on purpose: a malformed
   * or newer-than-SDK update is recorded in `state.errors`/`unknownUpdates`,
   * never thrown at the caller.
   */
  applyUpdate(sessionId: string, update: unknown): void;
  /** Route a raw notification: `session/update` is unwrapped, anything else audited. */
  applyNotification(method: string, params: unknown): void;
  setConnection(status: ConnectionStatus, detail?: string | null): void;
  setSessionInfo(sessionId: string, cwd: string, title: string | null): void;
  /** Move the streaming tail into `finalized` with the turn's stop reason. */
  finishTurn(stopReason: StopReason, usage?: Usage | null): void;
  /** Cancel mid-stream: mark unfinished tool calls, then finalize as cancelled. */
  cancel(): void;
  /**
   * Marks the start of a turn, clearing the cancelled-turn gate. `cancel()`
   * closes the turn, so the agent's trailing notifications cannot reopen it;
   * the next prompt must call this before its first update arrives.
   */
  beginTurn(): void;
  reset(): void;
  subscribe(listener: (state: ViewState) => void): Unsubscribe;
}

export function createStateStore(
  options: CreateStateStoreOptions = {},
): StateStore {
  const clock = options.now ?? ((): number => Date.now());
  const bootstrapProjectDir = options.projectDir ?? "";
  const maxTextChars = options.maxTextChars ?? MAX_TEXT_CHARS;
  const maxFinalizedMessages =
    options.maxFinalizedMessages ?? DEFAULT_MAX_FINALIZED_MESSAGES;
  const maxUnknownUpdates = options.maxUnknownUpdates ?? MAX_UNKNOWN_UPDATES;

  let current = initialViewState(bootstrapProjectDir);
  let sequence = 0;
  // A cancelled turn is closed: `cancel()` finalizes the tail, and vibe keeps
  // flushing trailing `session/update` notifications afterwards (text, usage,
  // tool_call_update). Applying them would reopen a streaming tail that nothing
  // finalizes, so the view model would never return to idle
  // (archived live phase-3 record step 5, tag `archive/process-docs-pre-v0.2.0`).
  // The aborted remainder is dropped until the next prompt calls `beginTurn()`.
  let turnClosed = false;
  const listeners = new Set<(state: ViewState) => void>();

  const buildOptions = (seq: number): ReduceOptions => ({
    now: clock(),
    sequence: seq,
    maxTextChars,
    maxFinalizedMessages,
    maxUnknownUpdates,
  });

  const nextSequence = (): number => {
    sequence += 1;
    return sequence;
  };

  const commit = (next: ViewState): void => {
    if (next === current) {
      return;
    }
    current = next;
    for (const listener of [...listeners]) {
      try {
        listener(current);
      } catch {
        // A broken subscriber must not corrupt state or starve other listeners.
      }
    }
  };

  return {
    get state(): ViewState {
      return current;
    },
    getState(): ViewState {
      return current;
    },

    applyUpdate(sessionId: string, update: unknown): void {
      if (turnClosed) return;
      const seq = nextSequence();
      try {
        if (typeof sessionId !== "string" || sessionId.length === 0) {
          throw new TypeError("sessionId must be a non-empty string");
        }
        commit(reduceSessionUpdate(current, sessionId, update, buildOptions(seq)));
      } catch (error) {
        commit(recordError(current, error, buildOptions(seq)));
      }
    },

    applyNotification(method: string, params: unknown): void {
      if (method === "session/update" && turnClosed) return;
      const seq = nextSequence();
      if (method === "session/update") {
        try {
          if (typeof params !== "object" || params === null) {
            throw new TypeError("session/update notification params must be an object");
          }
          const record = params as Readonly<Record<string, unknown>>;
          const sessionId = record["sessionId"];
          if (typeof sessionId !== "string" || sessionId.length === 0) {
            throw new TypeError(
              "session/update notification is missing a session id",
            );
          }
          commit(
            reduceSessionUpdate(
              current,
              sessionId,
              record["update"],
              buildOptions(seq),
            ),
          );
        } catch (error) {
          commit(recordError(current, error, buildOptions(seq)));
        }
        return;
      }
      // onNotification("*") fallback: unknown notification methods are audited.
      commit(recordUnknown(current, method, params, buildOptions(seq)));
    },

    setConnection(status: ConnectionStatus, detail: string | null = null): void {
      commit(setConnectionState(current, status, detail));
    },

    setSessionInfo(sessionId: string, cwd: string, title: string | null): void {
      // A new or loaded session starts fresh; the previous turn's cancel gate
      // must not swallow its replayed updates.
      turnClosed = false;
      commit(setSessionInfoState(current, sessionId, cwd, title));
    },

    finishTurn(stopReason: StopReason, usage: Usage | null = null): void {
      commit(
        finishTurnState(current, stopReason, usage, buildOptions(nextSequence())),
      );
    },

    cancel(): void {
      commit(cancelTurnState(current, buildOptions(nextSequence())));
      turnClosed = true;
    },

    beginTurn(): void {
      turnClosed = false;
    },

    reset(): void {
      sequence = 0;
      turnClosed = false;
      current = initialViewState(bootstrapProjectDir);
      for (const listener of [...listeners]) {
        try {
          listener(current);
        } catch {
          // See commit(): subscriber failures are isolated.
        }
      }
    },

    subscribe(listener: (state: ViewState) => void): Unsubscribe {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}
