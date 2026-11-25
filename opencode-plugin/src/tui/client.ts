/**
 * Race-safe live activity client for the TUI panel (architecture.md rev 2
 * section 7.4, research/rpc.md (c)):
 *
 *   1. subscribe to the `activity` event FIRST;
 *   2. then list invocations and replay each via getSnapshot/getEventsAfter;
 *   3. live events that arrive before an invocation is hydrated are buffered
 *      per invocation, then merged after the replay in seq order.
 *
 * De-duplication is by (invocationId, seq): the store assigns seq at append
 * before emit, so a seq at or below the last applied one is a replay overlap.
 * Pre-subscribe events are lost on the SSE bus, which is why the replay is not
 * optional.
 *
 * This module only reads: it calls the five read methods, never emits, never
 * cancels, and `ui.panel.open` is the only UI mutation (auto-open, once per
 * invocation, never focus).
 */

import { VIBE_ACTIVITY_RPC, VIBE_ACTIVITY_RPC_ID } from "../rpc.js";

import type { TuiContext } from "./context.js";
import { applyEvent, createInvocationModel, type InvocationModel } from "./model.js";
import {
  isTerminalType,
  parseActivityEvent,
  parseEvents,
  parseInvocationList,
  parseSnapshot,
  type ActivityEvent,
  type InvocationSummary,
} from "./types.js";

/** Slot, panel and RPC name (architecture.md rev 2 sections 2.1/10.1). */
export const PANEL_NAME = VIBE_ACTIVITY_RPC_ID;

const MAX_INVOCATIONS = 50;
const MAX_PENDING_PER_INVOCATION = 200;

export type ActivityClientContext = Pick<TuiContext, "client" | "ui">;

export interface ActivityClientOptions {
  /** Auto-open the panel for the current session once per invocation. */
  readonly autoOpen?: boolean;
  /** Injectable clock for elapsed-time rendering. */
  readonly now?: () => number;
  /** Invocation retention for the UI model; defaults to the store's 50. */
  readonly maxInvocations?: number;
}

export interface ActivityState {
  readonly invocations: readonly InvocationModel[];
  readonly selected: InvocationModel | undefined;
  readonly historyExpired: boolean;
  readonly keybindConflict: boolean;
}

export interface ActivityClient {
  /** Resolves when the initial replay finished (or immediately when it failed). */
  readonly ready: Promise<void>;
  state(): ActivityState;
  subscribe(listener: () => void): () => void;
  select(invocationId: string): void;
  selectRelative(delta: number): void;
  /** Set by the entry when another command owns the configured key. */
  setKeybindConflict(value: boolean): void;
  dispose(): void;
}

interface ActivityRpc {
  readonly events: {
    on(name: string, handler: (data: unknown) => void): () => void;
  };
  listInvocations(input: Record<string, never>): Promise<unknown>;
  getSnapshot(input: { invocationId: string }): Promise<unknown>;
  getEventsAfter(input: { invocationId: string; afterSeq: number }): Promise<unknown>;
}

function bySeq(a: ActivityEvent, b: ActivityEvent): number {
  return a.seq - b.seq;
}

export function createActivityClient(
  context: ActivityClientContext,
  options: ActivityClientOptions = {},
): ActivityClient {
  const maxInvocations = options.maxInvocations ?? MAX_INVOCATIONS;
  const models = new Map<string, InvocationModel>();
  const pending = new Map<string, ActivityEvent[]>();
  const hydrated = new Set<string>();
  const autoOpened = new Set<string>();
  const listeners = new Set<() => void>();

  let selectedId: string | undefined;
  let manualSelection = false;
  let keybindConflict = false;
  let disposed = false;
  let replayDone = false;
  let unsubscribe: (() => void) | undefined;

  function notify(): void {
    if (disposed) return;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A panel listener must never break the stream; drop its error.
      }
    }
  }

  function currentSessionID(): string | undefined {
    try {
      const route = context.ui.router.current();
      return route.type === "session" ? route.sessionID : undefined;
    } catch {
      return undefined;
    }
  }

  function sortedModels(): InvocationModel[] {
    return [...models.values()].sort((a, b) => b.startedAt - a.startedAt);
  }

  function ensureModel(summary: InvocationSummary): InvocationModel {
    const existing = models.get(summary.invocationId);
    if (existing !== undefined) return existing;
    const model = createInvocationModel(summary);
    models.set(summary.invocationId, model);
    if (models.size > maxInvocations) evict();
    return model;
  }

  function modelFromEvent(event: ActivityEvent): InvocationModel {
    return ensureModel({
      invocationId: event.invocationId,
      opencodeSessionID: event.opencodeSessionID,
      status: "running",
      startedAt: event.at,
      lastSeq: 0,
      closed: false,
    });
  }

  /** Evicts the oldest closed invocation; active ones are never dropped by count. */
  function evict(): void {
    for (const [id, model] of models) {
      if (models.size <= maxInvocations) return;
      if (model.closed) {
        if (selectedId === id) selectedId = undefined;
        models.delete(id);
      }
    }
  }

  function pickDefaultSelection(): void {
    const all = sortedModels();
    if (all.length === 0) {
      selectedId = undefined;
      return;
    }
    const session = currentSessionID();
    const running = all.find(
      (model) => !model.closed && (session === undefined || model.opencodeSessionID === session),
    );
    if (running !== undefined) {
      selectedId = running.invocationId;
      return;
    }
    const sameSession = all.find(
      (model) => session !== undefined && model.opencodeSessionID === session,
    );
    selectedId = (sameSession ?? all[0])?.invocationId;
  }

  function maybeAutoOpen(model: InvocationModel, event: ActivityEvent): void {
    if (options.autoOpen === false) return;
    if (model.closed || isTerminalType(event.type)) return;
    if (autoOpened.has(model.invocationId)) return;
    const session = currentSessionID();
    if (session === undefined || session !== event.opencodeSessionID) return;
    autoOpened.add(model.invocationId);
    try {
      // Runs from the event handler: ui.panel.open is false during setup and on
      // the home route, and it never focuses the panel.
      context.ui.panel.open(PANEL_NAME);
    } catch {
      // The host may be between routes; auto-open is best-effort.
    }
  }

  function applyLive(event: ActivityEvent): void {
    const model = models.get(event.invocationId) ?? modelFromEvent(event);
    if (event.seq <= model.lastSeq) return;
    applyEvent(model, event);
    maybeAutoOpen(model, event);
    if (!manualSelection) {
      const session = currentSessionID();
      if (session !== undefined && session === event.opencodeSessionID) {
        selectedId = model.invocationId;
      } else if (selectedId === undefined) {
        selectedId = model.invocationId;
      }
    }
    notify();
  }

  function buffer(event: ActivityEvent): void {
    const list = pending.get(event.invocationId) ?? [];
    list.push(event);
    if (list.length > MAX_PENDING_PER_INVOCATION) {
      list.splice(0, list.length - MAX_PENDING_PER_INVOCATION);
    }
    pending.set(event.invocationId, list);
  }

  function flushPending(model: InvocationModel): void {
    const buffered = pending.get(model.invocationId);
    if (buffered === undefined) return;
    pending.delete(model.invocationId);
    buffered.sort(bySeq);
    for (const event of buffered) {
      if (event.seq <= model.lastSeq) continue;
      applyEvent(model, event);
      maybeAutoOpen(model, event);
    }
  }

  function noteExpiry(model: InvocationModel, lastSeq: number, events: readonly ActivityEvent[]): void {
    if (lastSeq === 0) return;
    if (events.length === 0) {
      model.historyExpired = true;
      return;
    }
    const first = events[0];
    const last = events[events.length - 1];
    if (first === undefined || last === undefined) return;
    if (first.seq > 1 || last.seq < lastSeq) model.historyExpired = true;
  }

  async function hydrateOne(rpc: ActivityRpc, summary: InvocationSummary): Promise<void> {
    const model = ensureModel(summary);
    try {
      const snapshot = parseSnapshot(await rpc.getSnapshot({ invocationId: summary.invocationId }));
      if (disposed) return;
      if (snapshot !== null) {
        model.status = snapshot.invocation.status;
        model.closed = snapshot.invocation.closed;
        const events = [...snapshot.events].sort(bySeq);
        noteExpiry(model, snapshot.invocation.lastSeq, events);
        for (const event of events) {
          if (event.seq <= model.lastSeq) continue;
          applyEvent(model, event);
          maybeAutoOpen(model, event);
        }
        // Catch up with anything the snapshot did not include (events between
        // snapshot and this call, or a store that returned a partial page).
        if (snapshot.invocation.lastSeq > model.lastSeq) {
          const after = parseEvents(
            await rpc.getEventsAfter({
              invocationId: summary.invocationId,
              afterSeq: model.lastSeq,
            }),
          );
          if (disposed) return;
          for (const event of after.sort(bySeq)) {
            if (event.seq <= model.lastSeq) continue;
            applyEvent(model, event);
            maybeAutoOpen(model, event);
          }
        }
      }
    } catch {
      // Replay is best-effort: live events keep the model current.
    } finally {
      if (!disposed) {
        hydrated.add(summary.invocationId);
        flushPending(model);
      }
    }
  }

  async function hydrate(rpc: ActivityRpc): Promise<void> {
    try {
      const summaries = parseInvocationList(await rpc.listInvocations({}));
      if (disposed) return;
      for (const summary of summaries) ensureModel(summary);
      for (const summary of summaries) {
        if (disposed) return;
        await hydrateOne(rpc, summary);
      }
      // Invocations that appeared live while the list was loading never made
      // it into the list; apply their buffered events now.
      for (const [invocationId, buffered] of [...pending]) {
        if (hydrated.has(invocationId)) continue;
        const first = buffered[0];
        if (first === undefined) continue;
        const model = modelFromEvent(first);
        flushedWithoutSnapshot(model, buffered);
      }
      if (!manualSelection) pickDefaultSelection();
      replayDone = true;
    } finally {
      if (!disposed) notify();
    }
  }

  function flushedWithoutSnapshot(model: InvocationModel, buffered: ActivityEvent[]): void {
    hydrated.add(model.invocationId);
    pending.delete(model.invocationId);
    buffered.sort(bySeq);
    for (const event of buffered) {
      if (event.seq <= model.lastSeq) continue;
      applyEvent(model, event);
      maybeAutoOpen(model, event);
    }
  }

  function onWireEvent(data: unknown): void {
    if (disposed) return;
    const event = parseActivityEvent(data);
    if (event === null) return;
    if (!hydrated.has(event.invocationId)) {
      // Before the initial replay settles, stay conservative: replay wins and
      // the buffered live event is merged afterwards in seq order.
      if (!replayDone) {
        buffer(event);
        return;
      }
      // After the replay, an unknown invocation started after the list call;
      // every event from its start is arriving live, so it is safe to render.
      hydrated.add(event.invocationId);
    }
    applyLive(event);
  }

  const ready = (async (): Promise<void> => {
    try {
      const rpc = context.client.rpc(VIBE_ACTIVITY_RPC);
      // Subscribe BEFORE any method call: pre-subscribe events are lost.
      unsubscribe = rpc.events.on("activity", onWireEvent);
      await hydrate(rpc);
    } catch {
      // A failed RPC surface must not break the TUI; the panel renders empty.
      replayDone = true;
      notify();
    }
  })();

  return {
    ready,
    state(): ActivityState {
      const invocations = sortedModels();
      const selected =
        (selectedId === undefined ? undefined : models.get(selectedId)) ??
        invocations[0];
      return {
        invocations,
        selected,
        historyExpired: selected?.historyExpired ?? false,
        keybindConflict,
      };
    },
    subscribe(listener: () => void): () => void {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    select(invocationId: string): void {
      if (!models.has(invocationId)) return;
      selectedId = invocationId;
      manualSelection = true;
      notify();
    },
    selectRelative(delta: number): void {
      const invocations = sortedModels();
      if (invocations.length === 0) return;
      const current = invocations.findIndex((model) => model.invocationId === selectedId);
      const from = current === -1 ? 0 : current;
      const next = invocations[(from + delta + invocations.length) % invocations.length];
      if (next === undefined) return;
      selectedId = next.invocationId;
      manualSelection = true;
      notify();
    },
    setKeybindConflict(value: boolean): void {
      if (keybindConflict === value) return;
      keybindConflict = value;
      notify();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (unsubscribe !== undefined) {
        try {
          unsubscribe();
        } catch {
          // Unsubscribe is best-effort during unload.
        }
        unsubscribe = undefined;
      }
      listeners.clear();
      models.clear();
      pending.clear();
      hydrated.clear();
      autoOpened.clear();
      selectedId = undefined;
    },
  };
}
