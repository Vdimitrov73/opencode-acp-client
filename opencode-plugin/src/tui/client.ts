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
 *
 * Renders are coalesced: stream events mark the panel dirty and a single
 * microtask delivers at most one notification per task, so a burst of broadcast
 * frames rebuilds the panel once. Events that cannot change what is rendered (a
 * non-selected invocation's feed, with the selection and the invocation list
 * unchanged) do not notify at all; their models stay current, so selecting such
 * an invocation renders its latest state.
 *
 * The replay is batched: invocations are hydrated HYDRATE_CONCURRENCY at a time
 * and every completed hydration schedules a render through the same coalescer,
 * so a cold panel paints progressively instead of after the last round trip. A
 * closed invocation that nobody is looking at is not replayed at all - the panel
 * only renders the selected invocation's feed and the selector list, and both
 * come from its summary - but it is still marked hydrated and still merges its
 * buffered live events, so later events keep applying to it.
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

/**
 * Replay fan-out: the summaries are hydrated in batches of this size, so up to
 * this many getSnapshot round trips overlap instead of one per invocation
 * (research perf-tui.md finding 5). Small enough to stay a polite burst against
 * the host's RPC surface, large enough that 50 invocations cost ~9 rounds.
 */
export const HYDRATE_CONCURRENCY = 6;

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
  // Coalescing state: `dirty` says a render is owed, `scheduled` says a
  // microtask is already queued to deliver it.
  let dirty = false;
  let scheduled = false;
  // Cached route session. A host `router.current()` read is only re-issued when
  // an event proves the cache may be stale (see sessionIDFor).
  let sessionRead = false;
  let sessionID: string | undefined;

  function deliver(): void {
    if (disposed) return;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A panel listener must never break the stream; drop its error.
      }
    }
  }

  /** Immediate delivery for user-driven changes (selection, keybind note). */
  function notify(): void {
    dirty = false;
    deliver();
  }

  /**
   * Coalesced delivery for stream events: at most one render per task instead of
   * one per broadcast frame (every event used to rebuild the whole panel view
   * and push a scrollTo to the host). Listeners read `state()` at flush time, so
   * the render sees the accumulated model exactly as if each event had
   * notified.
   */
  function scheduleNotify(): void {
    if (disposed) return;
    dirty = true;
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!dirty) return;
      dirty = false;
      deliver();
    });
  }

  function currentSessionID(): string | undefined {
    if (sessionRead) return sessionID;
    try {
      const route = context.ui.router.current();
      sessionID = route.type === "session" ? route.sessionID : undefined;
    } catch {
      sessionID = undefined;
    }
    sessionRead = true;
    return sessionID;
  }

  /**
   * Reads the route session for one event, invalidating the cache when the
   * event's session differs from the cached one: a route change shows up as the
   * first event of the new session, so the host lookup happens once per route
   * change instead of once per event. With no cached session (home route) the
   * lookup stays per event, which is what the uncached client did anyway and
   * keeps auto-open correct after navigating back into a session.
   */
  function sessionIDFor(event: ActivityEvent): string | undefined {
    if (!sessionRead || sessionID !== event.opencodeSessionID) sessionRead = false;
    return currentSessionID();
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

  /** The invocation a fresh client would select, without mutating the selection. */
  function defaultSelectionId(all: readonly InvocationModel[]): string | undefined {
    const first = all[0];
    if (first === undefined) return undefined;
    const session = currentSessionID();
    const running = all.find(
      (model) => !model.closed && (session === undefined || model.opencodeSessionID === session),
    );
    if (running !== undefined) return running.invocationId;
    const sameSession = all.find(
      (model) => session !== undefined && model.opencodeSessionID === session,
    );
    return (sameSession ?? first).invocationId;
  }

  function pickDefaultSelection(): void {
    selectedId = defaultSelectionId(sortedModels());
  }

  /**
   * The invocation a full replay is owed to while the list is still hydrating:
   * the manual selection when the user made one, otherwise the invocation
   * pickDefaultSelection would choose. Live status changes are still buffered at
   * this point, so the answer is stable within a batch.
   */
  function replayTargetId(): string | undefined {
    return manualSelection ? selectedId : defaultSelectionId(sortedModels());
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
    const known = models.get(event.invocationId);
    const model = known ?? modelFromEvent(event);
    if (event.seq <= model.lastSeq) return;
    const statusBefore = model.status;
    const session = sessionIDFor(event);
    applyEvent(model, event);
    maybeAutoOpen(model, event);
    let selectionChanged = false;
    if (!manualSelection) {
      const previous = selectedId;
      if (session !== undefined && session === event.opencodeSessionID) {
        selectedId = model.invocationId;
      } else if (selectedId === undefined) {
        selectedId = model.invocationId;
      }
      selectionChanged = selectedId !== previous;
    }
    // Rendered output comes from the selected invocation plus the shared
    // selector list (view.ts selectorLines, one `[status]` per invocation), so
    // an event that changes neither one owes no render. The model is already
    // current either way: the next notify - the selected invocation's next
    // event, a selection switch or a list change - renders the accumulated
    // state, so dropping the notify cannot lose or reorder events.
    const rendersSelection = selectionChanged || selectedId === model.invocationId;
    const changesList = known === undefined || model.status !== statusBefore;
    if (rendersSelection || changesList) scheduleNotify();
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

  async function hydrateOne(
    rpc: ActivityRpc,
    summary: InvocationSummary,
    replayTarget: string | undefined,
  ): Promise<void> {
    const model = ensureModel(summary);
    try {
      // Lazy skip: a closed invocation that is not the replay target needs no
      // snapshot. Nothing renders its feed (the selector shows its summary
      // status) and its buffered live events still merge in the finally block,
      // so it stays current instead of stranding them behind a replay.
      if (model.closed && model.invocationId !== replayTarget) return;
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
        // Progressive paint: each landed invocation owes a render, coalesced
        // with the other landings of the same task.
        scheduleNotify();
      }
    }
  }

  async function hydrate(rpc: ActivityRpc): Promise<void> {
    try {
      const summaries = parseInvocationList(await rpc.listInvocations({}));
      if (disposed) return;
      for (const summary of summaries) ensureModel(summary);
      for (let index = 0; index < summaries.length; index += HYDRATE_CONCURRENCY) {
        if (disposed) return;
        const batch = summaries.slice(index, index + HYDRATE_CONCURRENCY);
        // Evaluated once per batch: pickDefaultSelection reads the same models
        // and live events are still buffered while a batch is in flight.
        const replayTarget = replayTargetId();
        await Promise.all(batch.map((summary) => hydrateOne(rpc, summary, replayTarget)));
      }
      if (disposed) return;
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
      dirty = false;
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
      sessionRead = false;
      sessionID = undefined;
    },
  };
}
