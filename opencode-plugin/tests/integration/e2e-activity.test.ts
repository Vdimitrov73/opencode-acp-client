/**
 * End-to-end activity suites (plan 20261125-vibe-live-activity, w8): the real
 * execute path, the real facade, store, publisher and RPC registration, and the
 * real TUI client model, all driven by the fake-agent `activity` scenario from
 * tests/fake-agent/fake-agent.mjs (spawned read-only; no network, no
 * credentials, no model).
 *
 * Failure modes covered: the normalized wire sequence drifting (coalesced text,
 * plan replacement, usage dedupe, the per-update tool diffs versus the
 * last-wins coalesced tail the publisher broadcasts, permission and notice
 * mapping); thought text or the secret canary reaching an emitted payload, a store
 * snapshot or the fake agent's request log; concurrent invocations sharing an
 * invocationId or a store record; the concurrency slot not serializing; a
 * cancel that reports anything but `cancelling` -> `cancelled`, publishes late
 * updates, or reopens a closed record; a reload losing or double-applying
 * events (seq dedupe); expired history not falling back to the latest snapshot;
 * the ring/retention bounds regressing; and orphaned fake-agent processes.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Result, ToolContext } from "@opencode/plugin/promise/tool";
import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import { NULL_LOGGER } from "../../../src/logging/index.js";
import {
  ActivityStore,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_INVOCATIONS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_RETENTION_MS,
  type WireActivityEvent,
} from "../../src/activity/store.js";
import { createExecute } from "../../src/execute.js";
import { createActivityHandlers, createActivityServer, type ActivityServer } from "../../src/index.js";
import { createSemaphore } from "../../src/semaphore.js";
import { createActivityClient } from "../../src/tui/client.js";
import type { TuiContext } from "../../src/tui/context.js";
import type { InvocationModel } from "../../src/tui/model.js";
import { VIBE_ACTIVITY_RPC_ID } from "../../src/rpc.js";
import { createFakeRpcDomain, type EmittedEvent } from "../helpers/fake-rpc.js";
import { createManualTimers } from "../helpers/manual-timers.js";

const FAKE_AGENT = fileURLToPath(
  new URL("../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);
const TMP_ROOT = "/tmp/opencode";
/** Thought sentinel of the `activity` scenario; must never leave the mapper. */
const THOUGHT_MARKER = "thought-marker-7f3a9c";
/** sk-shaped canary in tool content and a notice; must be redacted or absent. */
const CANARY_SECRET = "sk-testcanary1234567890abcdef";

/**
 * The normalized sequence the `activity` scenario must publish, in order, with
 * consecutive `tool_updated` events of one tool call collapsed to one entry.
 */
const EXPECTED_SEQUENCE = [
  "invocation_started",
  "process_started",
  "acp_initialized",
  "session_created",
  "prompt_submitted",
  "reasoning_activity",
  "assistant_chunk",
  "tool_started",
  "tool_updated",
  "tool_completed",
  "plan_updated",
  "plan_updated",
  "usage_updated",
  "permission_requested",
  "permission_approved",
  "tool_started",
  "tool_completed",
  "warning",
  "assistant_chunk",
  "assistant_completed",
  "reasoning_activity",
  "completed",
] as const;

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

interface InvocationLog {
  pid: number;
  readonly logPath: string;
  readonly eventsPath: string;
}

interface HarnessOptions {
  readonly scenarios: readonly string[];
  readonly concurrency?: number;
}

interface E2eHarness {
  readonly server: ActivityServer;
  readonly rpc: ReturnType<typeof createFakeRpcDomain>;
  readonly emitted: () => readonly EmittedEvent[];
  /** Events after the publisher (what `events.emit` actually delivered). */
  readonly published: () => readonly WireActivityEvent[];
  readonly execute: (input: unknown, context: ToolContext) => Promise<Result>;
  readonly context: (sessionID: string) => ToolContext;
  readonly abortFor: (sessionID: string) => AbortController;
  readonly agents: () => readonly VibeAgent[];
  readonly logs: () => readonly InvocationLog[];
  readonly asserts: () => readonly unknown[];
  /** Live-bus subscription, mirroring the host's broadcast to TUI clients. */
  readonly subscribe: (listener: (event: WireActivityEvent) => void) => () => void;
}

const workspaces: string[] = [];
const agents: VibeAgent[] = [];
const servers: ActivityServer[] = [];

function makeWorkspace(prefix: string): string {
  const directory = mkdtempSync(join(TMP_ROOT, `${prefix}-`));
  workspaces.push(directory);
  return directory;
}

function readJsonl<T>(path: string): T[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function startHarness(options: HarnessOptions): Promise<E2eHarness> {
  const workspace = makeWorkspace(`e2e-activity-${options.scenarios[0] ?? "default"}`);
  const server = createActivityServer();
  servers.push(server);
  const domain = createFakeRpcDomain();
  const listeners = new Set<(event: WireActivityEvent) => void>();

  // Wraps the fake RPC domain's emit so a delivery tap sees exactly what the
  // host would broadcast (post-coalescing, host-validated), not the raw store
  // stream the publisher buffers.
  const rpc = {
    get registrations(): number {
      return domain.registrations;
    },
    register: async (
      definition: Parameters<typeof domain.register>[0],
      handlers: Parameters<typeof domain.register>[1],
    ) => {
      const registration = await domain.register(definition, handlers);
      return {
        events: {
          emit: async (name: string, data: Record<string, unknown>) => {
            await registration.events.emit(name, data);
            const event = data as unknown as WireActivityEvent;
            for (const listener of [...listeners]) listener(event);
          },
        },
        dispose: async () => registration.dispose(),
      };
    },
  };
  await server.start(rpc as never);

  const created: VibeAgent[] = [];
  const logs: InvocationLog[] = [];
  const asserts: unknown[] = [];
  const scenarios = options.scenarios;
  let createCount = 0;

  const createAgent = async (core: VibeCoreOptions): Promise<VibeAgent> => {
    const index = createCount;
    createCount += 1;
    const entry: InvocationLog = {
      pid: -1,
      logPath: join(workspace, `agent-${index}.requests.jsonl`),
      eventsPath: join(workspace, `agent-${index}.events.jsonl`),
    };
    // Recorded before startup so a failure still leaves the wire log readable.
    logs.push(entry);
    const agent = await createVibeAgent({
      ...core,
      executablePath: process.execPath,
      args: [FAKE_AGENT, ...scenarios.flatMap((name) => ["--scenario", name])],
      env: {
        FAKE_AGENT_LOG: entry.logPath,
        FAKE_AGENT_EVENTS: entry.eventsPath,
        FAKE_AGENT_LOG_RESET: "1",
      },
      clientInfo: { name: "e2e-activity", version: "0.0.0" },
      logger: NULL_LOGGER,
      config: {
        startupTimeoutMs: 15_000,
        requestTimeoutMs: 15_000,
        permissionPolicy: "ask",
      },
    });
    entry.pid = agent.pid;
    created.push(agent);
    agents.push(agent);
    return agent;
  };

  const contexts = new Map<string, { abort: AbortController; context: ToolContext }>();
  const contextFor = (sessionID: string): ToolContext => {
    const existing = contexts.get(sessionID);
    if (existing !== undefined) return existing.context;
    const abort = new AbortController();
    const context = {
      sessionID,
      agent: "build",
      messageID: `msg_${sessionID}`,
      id: `call_${sessionID}`,
      signal: abort.signal,
      progress: async () => undefined,
    } as unknown as ToolContext;
    contexts.set(sessionID, { abort, context });
    return context;
  };

  const execute = createExecute({
    ctx: {
      location: { directory: workspace },
      session: {
        get: vi.fn(async () => ({ location: { directory: workspace } })),
      },
      permission: {
        assert: async (input: unknown) => {
          asserts.push(input);
        },
      },
    } as never,
    semaphore: createSemaphore(options.concurrency ?? 1),
    trackProcessManager: () => () => undefined,
    createAgent: createAgent as unknown as (
      core: VibeCoreOptions,
    ) => Promise<VibeAgent>,
    activity: { store: server.store, publisher: server.publisher },
  });

  return {
    server,
    rpc: domain,
    emitted: () => domain.emitted,
    published: () =>
      domain.emitted.map((entry) => entry.data as unknown as WireActivityEvent),
    execute,
    context: contextFor,
    abortFor: (sessionID: string): AbortController => {
      contextFor(sessionID);
      const entry = contexts.get(sessionID);
      if (entry === undefined) throw new Error(`no context for ${sessionID}`);
      return entry.abort;
    },
    agents: () => created,
    logs: () => logs,
    asserts: () => asserts,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Minimal TUI context backed by the REAL store handlers and live bus events. */
interface StoreTui {
  readonly context: TuiContext;
  readonly calls: () => readonly string[];
  emit(event: WireActivityEvent): void;
  setSession(sessionID: string | undefined): void;
  subscriberCount(): number;
}

function createStoreTui(store: ActivityStore, sessionID: string | undefined): StoreTui {
  const handlers = createActivityHandlers(store);
  const subscribers = new Set<(data: unknown) => void>();
  const calls: string[] = [];
  let route: { type: "home" } | { type: "session"; sessionID: string } =
    sessionID === undefined ? { type: "home" } : { type: "session", sessionID };

  const raw = {
    client: {
      rpc: (definition: { id: string }) => {
        calls.push(`rpc:${definition.id}`);
        return {
          events: {
            on: (name: string, handler: (data: unknown) => void) => {
              calls.push(`events.on:${name}`);
              subscribers.add(handler);
              return () => {
                subscribers.delete(handler);
              };
            },
          },
          listInvocations: async () => handlers.listInvocations(),
          getSnapshot: async (input: { invocationId: string }) => handlers.getSnapshot(input),
          getEventsAfter: async (input: { invocationId: string; afterSeq: number }) =>
            handlers.getEventsAfter(input),
        };
      },
    },
    ui: {
      router: {
        current: () => route,
      },
      panel: {
        open: () => true,
      },
    },
  };

  return {
    context: raw as unknown as TuiContext,
    calls: () => calls,
    emit(event: WireActivityEvent): void {
      for (const handler of [...subscribers]) handler(event);
    },
    setSession(next: string | undefined): void {
      route = next === undefined ? { type: "home" } : { type: "session", sessionID: next };
    },
    subscriberCount: () => subscribers.size,
  };
}

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try {
      await agent.dispose();
    } catch {
      // Each test asserts its own teardown; cleanup continues regardless.
    }
  }
  for (const server of servers.splice(0)) await server.close();
  for (const directory of workspaces.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function typesOf(events: readonly WireActivityEvent[]): string[] {
  return events.map((event) => event.type);
}

function count(types: readonly string[], type: string): number {
  return types.filter((entry) => entry === type).length;
}

/**
 * Event types with consecutive `tool_updated` events of the SAME tool call
 * collapsed onto one entry: the publisher merges those last-wins inside its
 * 75 ms window (F4b), so the broadcast carries one to N emissions for such a
 * run, and only the store keeps the full per-update flood.
 */
function coalescedTypes(events: readonly WireActivityEvent[]): string[] {
  const collapsed: string[] = [];
  let pendingCall: string | undefined;
  for (const event of events) {
    if (event.type !== "tool_updated") {
      pendingCall = undefined;
      collapsed.push(event.type);
      continue;
    }
    const toolCallId = (event as unknown as { toolCallId: string }).toolCallId;
    if (toolCallId === pendingCall) continue;
    pendingCall = toolCallId;
    collapsed.push(event.type);
  }
  return collapsed;
}

/** The store's uncoalesced per-update `tool_updated` flood, in seq order. */
function storedUpdates(
  events: readonly WireActivityEvent[],
  toolCallId: string,
): WireActivityEvent[] {
  return events.filter(
    (event) =>
      event.type === "tool_updated" &&
      (event as unknown as { toolCallId: string }).toolCallId === toolCallId,
  );
}

function payloadsOf(
  events: readonly WireActivityEvent[],
  invocationId: string,
): WireActivityEvent[] {
  return events.filter((event) => event.invocationId === invocationId);
}

function modelOf(client: { state(): { invocations: readonly InvocationModel[] } }, id: string): InvocationModel {
  const model = client.state().invocations.find((entry) => entry.invocationId === id);
  if (model === undefined) throw new Error(`no TUI model for ${id}`);
  return model;
}

describe("activity e2e: full normalized sequence", () => {
  it("publishes every mapped variant in order, coalesced, deduped and sanitized", async () => {
    const harness = await startHarness({ scenarios: ["activity"] });
    const sessionID = "ses_e2e_full";
    const result = await harness.execute({ task: "run the activity scenario" }, harness.context(sessionID));
    expect(result.metadata).toMatchObject({ status: "completed" });

    const agent = harness.agents()[0];
    if (agent === undefined) throw new Error("the fake agent was never spawned");
    const invocationId = agent.invocationId;
    const published = harness.published();

    // 1. Exact order and coalescing: the two thoughts collapse to one marker,
    //    the three deltas become one chunk, markdown plan_update and the info
    //    notice map to nothing, and the terminal event is last. Consecutive
    //    tool_updated events of one call may also merge (F4b), so the run is
    //    collapsed before the comparison; section 6 pins that tail.
    expect(coalescedTypes(published)).toEqual([...EXPECTED_SEQUENCE]);
    expect(published.filter((event) => event.type === "cancelled")).toEqual([]);
    expect(published.filter((event) => event.type === "failed")).toEqual([]);

    // 2. One registration serves the single `activity` event name.
    expect(harness.rpc.registrations).toBe(1);
    expect(harness.emitted().every((entry) => entry.name === "activity")).toBe(true);

    // 3. Store-assigned seq before emit, strictly increasing, tagged identity.
    expect(published[0]?.seq).toBe(1);
    for (let index = 1; index < published.length; index += 1) {
      expect(published[index]?.seq).toBeGreaterThan(published[index - 1]?.seq as number);
    }
    for (const event of published) {
      expect(event.invocationId).toBe(invocationId);
      expect(event.opencodeSessionID).toBe(sessionID);
      expect(typeof event.at).toBe("number");
    }

    // 4. Reasoning is a bare indicator, with exactly the declared keys.
    const reasoning = published.filter((event) => event.type === "reasoning_activity");
    expect(reasoning).toHaveLength(2);
    expect(reasoning[0]).toMatchObject({ active: true });
    expect(reasoning[1]).toMatchObject({ active: false });
    for (const event of reasoning) {
      expect(Object.keys(event).sort()).toEqual([
        "active",
        "at",
        "invocationId",
        "opencodeSessionID",
        "seq",
        "sessionId",
        "type",
      ]);
    }

    // 5. Coalesced assistant text, then the final aggregate text.
    const chunks = published
      .filter((event) => event.type === "assistant_chunk")
      .map((event) => (event as unknown as { delta: string }).delta);
    expect(chunks).toEqual(["Activity alpha beta.", " Done."]);
    const completion = published.find((event) => event.type === "assistant_completed");
    expect(completion).toMatchObject({ text: "Activity alpha beta. Done." });

    // 6. Two tool calls. The two tc-act-1 diff updates arrive 5 ms apart, so
    //    they coalesce last-wins inside the 75 ms window (F4b): the broadcast
    //    carries at least one and at most both, all for tc-act-1, and the last
    //    one is the completed update carrying the final cumulative diff.
    const started = published.filter((event) => event.type === "tool_started");
    expect(started.map((event) => (event as unknown as { toolCallId: string }).toolCallId)).toEqual([
      "tc-act-1",
      "tc-act-2",
    ]);
    expect(published.indexOf(started[1] as WireActivityEvent)).toBeGreaterThan(
      published.indexOf(published.find((event) => event.type === "permission_approved") as WireActivityEvent),
    );
    const updates = published.filter((event) => event.type === "tool_updated");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates.length).toBeLessThanOrEqual(2);
    expect(
      updates.every(
        (event) => (event as unknown as { toolCallId: string }).toolCallId === "tc-act-1",
      ),
    ).toBe(true);
    const lastUpdate = updates.at(-1) as WireActivityEvent;

    // Coalescing loses nothing: the store keeps the uncoalesced flood, so both
    // per-update diffs are still there in order, and the emitted tail is a
    // strictly rising subsequence of it that ends on the final update.
    const storedRecord = harness.server.store.snapshot(invocationId) as NonNullable<
      ReturnType<typeof harness.server.store.snapshot>
    >;
    const flood = storedUpdates(storedRecord.events, "tc-act-1");
    expect(flood.map((event) => (event as unknown as { diff: unknown }).diff)).toEqual([
      {
        path: expect.any(String),
        oldText: "const value = 1;\n",
        newText: "const value = 2;\nconst extra = 3;\n",
        added: 2,
        removed: 1,
      },
      {
        path: expect.any(String),
        oldText: "const value = 2;\nconst extra = 3;\n",
        newText: "const value = 2;\nconst extra = 4;\n",
        added: 1,
        removed: 1,
      },
    ]);
    const floodSeqs = flood.map((event) => event.seq);
    // The flood keeps both per-update statuses, so the coalesced tail is the
    // completed update rather than the in-progress one.
    expect(flood.map((event) => (event as unknown as { status?: string }).status)).toEqual([
      "in_progress",
      "completed",
    ]);
    for (const event of updates) expect(floodSeqs).toContain(event.seq);
    for (let index = 1; index < updates.length; index += 1) {
      expect(updates[index]?.seq).toBeGreaterThan(updates[index - 1]?.seq as number);
    }
    expect(lastUpdate.seq).toBe(floodSeqs.at(-1));
    expect(JSON.stringify(lastUpdate)).toBe(JSON.stringify(flood.at(-1)));
    expect(lastUpdate).toMatchObject({
      toolCallId: "tc-act-1",
      diff: {
        oldText: "const value = 2;\nconst extra = 3;\n",
        newText: "const value = 2;\nconst extra = 4;\n",
        added: 1,
        removed: 1,
      },
    });
    expect(lastUpdate).toMatchObject({ path: expect.stringMatching(/src\/hello\.ts$/) });
    expect(published.indexOf(published.filter((event) => event.type === "tool_completed")[0] as WireActivityEvent)).toBeGreaterThan(
      published.indexOf(lastUpdate),
    );

    // 7. Plan replaced in place: three entries, then the updated statuses.
    const plans = published.filter((event) => event.type === "plan_updated");
    expect(plans).toHaveLength(2);
    expect((plans[0] as unknown as { entries: unknown[] }).entries).toEqual([
      { content: "Inspect the project", status: "completed", priority: "high" },
      { content: "Apply the edit", status: "in_progress", priority: "medium" },
      { content: "Run tests", status: "pending", priority: "low" },
    ]);
    expect((plans[1] as unknown as { entries: unknown[] }).entries).toEqual([
      { content: "Inspect the project", status: "completed", priority: "high" },
      { content: "Apply the edit", status: "completed", priority: "medium" },
      { content: "Run tests", status: "in_progress", priority: "low" },
    ]);

    // 8. Usage last-wins inside one published payload.
    const usage = published.filter((event) => event.type === "usage_updated");
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      contextUsed: 1234,
      contextSize: 200_000,
      cost: { amount: 0.42, currency: "USD" },
    });

    // 9. Permissions are informational and carry the request identity.
    const requested = published.find((event) => event.type === "permission_requested");
    const approved = published.find((event) => event.type === "permission_approved");
    expect(requested).toMatchObject({
      requestId: expect.stringMatching(/^perm-/),
      toolCallId: "tc-act-2",
      title: "Execute: npm test",
      kind: "execute",
    });
    expect(approved).toBeDefined();
    expect((approved as unknown as { requestId: string }).requestId).toBe(
      (requested as unknown as { requestId: string }).requestId,
    );
    expect(harness.asserts()).toHaveLength(1);
    expect(harness.asserts()[0]).toMatchObject({
      sessionID,
      action: "shell",
      save: [],
    });

    // 10. Warning carries the canary redacted; info notice and markdown plan
    //     produce no event at all.
    const warning = published.find((event) => event.type === "warning");
    expect(warning).toMatchObject({ message: "Disk almost full: [redacted]" });
    const serialized = JSON.stringify(published);
    expect(serialized).not.toContain(CANARY_SECRET);
    expect(serialized).not.toContain("FYI");
    expect(serialized).not.toContain("Plan markdown");

    // 11. Thought text is absent from every payload, the store snapshot and the
    //     fake agent's request log (its behaviour log is the positive control).
    const snapshot = harness.server.store.snapshot(invocationId);
    expect(snapshot).not.toBeNull();
    expect(JSON.stringify(snapshot)).not.toContain(THOUGHT_MARKER);
    expect(JSON.stringify(snapshot)).not.toContain(CANARY_SECRET);
    const logText = readFileSync(harness.logs()[0]?.logPath as string, "utf8");
    expect(logText).not.toContain(THOUGHT_MARKER);
    expect(logText).not.toContain(CANARY_SECRET);
    const fakeEvents = readJsonl<FakeEvent>(harness.logs()[0]?.eventsPath as string);
    expect(fakeEvents).toContainEqual(
      expect.objectContaining({ event: "activity_thought_sent", marker: THOUGHT_MARKER }),
    );
    expect(fakeEvents).toContainEqual(
      expect.objectContaining({ event: "permission_outcome", outcome: "selected" }),
    );

    // 12. The store recorded everything that was published and closed cleanly;
    //     the open record status is the terminal one, and no late reopen.
    const st = snapshot as NonNullable<typeof snapshot>;
    expect(st.events.length).toBeGreaterThan(published.length);
    expect(st.invocation).toMatchObject({ status: "completed", closed: true });
    expect(st.events.at(-1)?.type).toBe("completed");
    const storedSeqs = new Set(st.events.map((event) => event.seq));
    for (const event of published) expect(storedSeqs.has(event.seq)).toBe(true);
    expect(
      harness.server.store.append(invocationId, {
        invocationId,
        at: Date.now(),
        type: "assistant_chunk",
        delta: "reopened",
      }),
    ).toBeNull();

    // 13. The fake agent's request log proves the real ACP round trip.
    const methods = readJsonl<{ method: string }>(harness.logs()[0]?.logPath as string).map(
      (entry) => entry.method,
    );
    expect(methods).toContain("initialize");
    expect(methods).toContain("session/new");
    expect(methods).toContain("session/prompt");

    // 14. No orphan: the execute finally reaped the fake agent.
    await waitFor(() => !isAlive(logsPid(harness)), "fake-agent exit");
  });
});

function logsPid(harness: E2eHarness): number {
  return harness.logs()[0]?.pid ?? -1;
}

describe("activity e2e: cancel representation", () => {
  it("goes cancelling -> cancelled, drops late updates and cannot reopen", async () => {
    const harness = await startHarness({ scenarios: ["activity", "late-updates"] });
    const sessionID = "ses_e2e_cancel";
    const context = harness.context(sessionID);
    const abort = harness.abortFor(sessionID);

    let cancellingBeforeTerminal:
      | { status: string; terminalEmitted: boolean }
      | undefined;
    const originalSetStatus = harness.server.store.setStatus.bind(harness.server.store);
    vi.spyOn(harness.server.store, "setStatus").mockImplementation(
      (invocationId: string, status: never) => {
        if (cancellingBeforeTerminal === undefined) {
          cancellingBeforeTerminal = {
            status,
            terminalEmitted: harness
              .published()
              .some((event) => event.type === "cancelled" || event.type === "completed"),
          };
        }
        return originalSetStatus(invocationId, status);
      },
    );

    const pending = harness.execute({ task: "cancel mid turn" }, context);
    await waitFor(
      () => harness.published().some((event) => event.type === "reasoning_activity"),
      "the first published activity event",
    );
    abort.abort();
    const result = await pending;
    expect(result.metadata).toMatchObject({ status: "cancelled" });

    const published = harness.published();
    const types = typesOf(published);
    expect(types.filter((type) => type === "cancelled")).toHaveLength(1);
    expect(types.at(-1)).toBe("cancelled");
    expect(types).not.toContain("completed");

    // The live status became `cancelling` before the terminal event was emitted.
    expect(cancellingBeforeTerminal).toMatchObject({
      status: "cancelling",
      terminalEmitted: false,
    });

    const agent = harness.agents()[0];
    if (agent === undefined) throw new Error("the fake agent was never spawned");
    const invocationId = agent.invocationId;

    // The fake agent really sent two post-cancel updates...
    await waitFor(
      () =>
        readJsonl<FakeEvent>(harness.logs()[0]?.eventsPath as string).some(
          (entry) => entry.event === "late_updates_sent",
        ),
      "the fake agent's late_updates_sent record",
    );
    const fakeEvents = readJsonl<FakeEvent>(harness.logs()[0]?.eventsPath as string);
    expect(fakeEvents).toContainEqual(expect.objectContaining({ event: "cancel_observed" }));

    // ...and none of them reached an event or the store.
    const snapshot = harness.server.store.snapshot(invocationId);
    const st = snapshot as NonNullable<typeof snapshot>;
    expect(JSON.stringify(published)).not.toContain("late 1");
    expect(JSON.stringify(published)).not.toContain("late 2");
    expect(JSON.stringify(st)).not.toContain("late 1");
    expect(JSON.stringify(st)).not.toContain("late 2");
    expect(JSON.stringify(st)).not.toContain(THOUGHT_MARKER);
    expect(st.invocation).toMatchObject({ status: "cancelled", closed: true });
    expect(st.events.at(-1)?.type).toBe("cancelled");

    // A closed record never reopens, even with a valid event.
    const before = st.events.length;
    expect(
      harness.server.store.append(invocationId, {
        invocationId,
        at: Date.now(),
        type: "assistant_chunk",
        delta: "late 3",
      }),
    ).toBeNull();
    expect(harness.server.store.snapshot(invocationId)?.events).toHaveLength(before);
    expect(harness.published()).toHaveLength(published.length);

    await waitFor(() => !isAlive(agent.pid), "fake-agent exit");
  });
});

describe("activity e2e: concurrency isolation", () => {
  it("runs two invocations in parallel with distinct ids, records and TUI models", async () => {
    const harness = await startHarness({ scenarios: ["activity"], concurrency: 2 });
    const firstSession = "ses_iso_a";
    const secondSession = "ses_iso_b";

    const [first, second] = await Promise.all([
      harness.execute({ task: "first" }, harness.context(firstSession)),
      harness.execute({ task: "second" }, harness.context(secondSession)),
    ]);
    expect(first.metadata).toMatchObject({ status: "completed" });
    expect(second.metadata).toMatchObject({ status: "completed" });

    const spawned = harness.agents();
    expect(spawned).toHaveLength(2);
    const ids = spawned.map((agent) => agent.invocationId);
    expect(new Set(ids).size).toBe(2);

    // Separate store records, each tagged with its own host session.
    const records = ids.map((id) => harness.server.store.snapshot(id));
    expect(records.every((record) => record !== null)).toBe(true);
    for (const record of records) {
      const record2 = record as NonNullable<typeof record>;
      expect(record2.invocation).toMatchObject({ status: "completed", closed: true });
    }
    expect(records.map((record) => record?.invocation.opencodeSessionID).sort()).toEqual([
      firstSession,
      secondSession,
    ]);

    // Filtering the interleaved bus by invocation yields one coherent stream
    // per call: no event is attributed to the wrong invocation, and the
    // coalescing groups differ only by where the other call's immediate events
    // forced a shared flush.
    const published = harness.published();
    expect(published.every((event) => ids.includes(event.invocationId))).toBe(true);
    for (const id of ids) {
      const mine = payloadsOf(published, id);
      const record = harness.server.store.snapshot(id) as NonNullable<
        ReturnType<typeof harness.server.store.snapshot>
      >;
      const expectedSession = record.invocation.opencodeSessionID;
      expect([firstSession, secondSession]).toContain(expectedSession);
      for (const event of mine) expect(event.opencodeSessionID).toBe(expectedSession);

      const types = typesOf(mine);
      expect(types.slice(0, 5)).toEqual([
        "invocation_started",
        "process_started",
        "acp_initialized",
        "session_created",
        "prompt_submitted",
      ]);
      expect(types.at(-1)).toBe("completed");
      expect(count(types, "reasoning_activity")).toBe(2);
      expect(count(types, "assistant_chunk")).toBeGreaterThanOrEqual(2);
      expect(count(types, "plan_updated")).toBe(2);
      expect(count(types, "tool_started")).toBe(2);
      // The two tc-act-1 updates coalesce last-wins inside one window, so the
      // broadcast carries one or both; the store keeps both either way.
      const updateCount = count(types, "tool_updated");
      expect(updateCount).toBeGreaterThanOrEqual(1);
      expect(updateCount).toBeLessThanOrEqual(2);
      expect(storedUpdates(record.events, "tc-act-1")).toHaveLength(2);
      expect(mine.filter((event) => event.type === "tool_updated").at(-1)).toMatchObject({
        toolCallId: "tc-act-1",
        diff: {
          oldText: "const value = 2;\nconst extra = 3;\n",
          newText: "const value = 2;\nconst extra = 4;\n",
          added: 1,
          removed: 1,
        },
      });
      expect(count(types, "tool_completed")).toBe(2);
      expect(count(types, "permission_requested")).toBe(1);
      expect(count(types, "permission_approved")).toBe(1);
      expect(count(types, "warning")).toBe(1);
      const deltas = mine
        .filter((event) => event.type === "assistant_chunk")
        .map((event) => (event as unknown as { delta: string }).delta);
      // Coalescing may split at a flush forced by the other call; the text is
      // never lost and never duplicated.
      expect(deltas.join("")).toBe("Activity alpha beta. Done.");
      expect(mine.find((event) => event.type === "assistant_completed")).toMatchObject({
        text: "Activity alpha beta. Done.",
      });
      const usage = mine.filter((event) => event.type === "usage_updated");
      expect(usage.at(-1)).toMatchObject({
        contextUsed: 1234,
        cost: { amount: 0.42 },
      });
      expect(JSON.stringify(mine)).not.toContain(THOUGHT_MARKER);
      expect(JSON.stringify(mine)).not.toContain(CANARY_SECRET);
    }
    // Both invocations are on the same broadcast bus: the tags filter
    // rendering, they are not access control.
    expect(new Set(published.map((event) => event.invocationId))).toEqual(new Set(ids));

    // The TUI keeps one model per invocation, hydrated from the real handlers.
    const tui = createStoreTui(harness.server.store, firstSession);
    const client = createActivityClient(tui.context);
    await client.ready;
    const models = client.state().invocations;
    expect(models).toHaveLength(2);

    // Replay is owed only to the selected invocation: closed invocations that
    // nobody selected are skipped, so the route session's invocation - the
    // default selection - is the one that carries the full replayed feed.
    const selected = client.state().selected;
    expect(selected?.opencodeSessionID).toBe(firstSession);
    const replayed = models.find((model) => model.invocationId === selected?.invocationId);
    if (replayed === undefined) throw new Error("the selected invocation was never modelled");
    expect(replayed.assistant).toBe("Activity alpha beta. Done.");
    expect(replayed.plan.at(-1)).toMatchObject({ content: "Run tests", status: "in_progress" });
    expect(replayed.usage).toMatchObject({ contextUsed: 1234 });
    expect(replayed.tools.map((tool) => tool.toolCallId)).toEqual(["tc-act-1", "tc-act-2"]);
    expect(replayed.permissions.at(-1)).toMatchObject({ state: "approved" });
    expect(replayed.historyExpired).toBe(false);

    // The other invocation still appears in the state the selector renders, with
    // the status from its summary and no replayed content behind it.
    const skipped = models.find((model) => model.invocationId !== replayed.invocationId);
    if (skipped === undefined) throw new Error("the other invocation was never modelled");
    expect(skipped.opencodeSessionID).toBe(secondSession);
    expect(skipped.status).toBe("completed");
    expect(skipped.closed).toBe(true);
    expect(skipped.lastSeq).toBe(0);
    expect(skipped.assistant).toBe("");
    expect(skipped.finalText).toBeUndefined();
    expect(skipped.plan).toEqual([]);
    expect(skipped.tools).toEqual([]);
    expect(skipped.permissions).toEqual([]);
    expect(skipped.usage).toBeUndefined();
    expect(skipped.historyExpired).toBe(false);

    expect(new Set(models.map((model) => model.opencodeSessionID))).toEqual(
      new Set([firstSession, secondSession]),
    );
    client.dispose();

    for (const agent of spawned) await waitFor(() => !isAlive(agent.pid), "fake-agent exit");
  });

  it("serializes at concurrency 1: the second agent spawns only after the first finishes", async () => {
    const harness = await startHarness({ scenarios: ["activity"], concurrency: 1 });
    const first = harness.execute({ task: "first" }, harness.context("ses_serial_a"));
    await waitFor(
      () => harness.published().some((event) => event.type === "tool_started"),
      "the first invocation to reach its tool call",
    );
    const second = harness.execute({ task: "second" }, harness.context("ses_serial_b"));
    // Hold the assertion while the first is still streaming.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
    expect(harness.logs()).toHaveLength(1);

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.metadata).toMatchObject({ status: "completed" });
    expect(secondResult.metadata).toMatchObject({ status: "completed" });
    expect(harness.logs()).toHaveLength(2);
    expect(harness.server.store.size).toBe(2);

    const ids = harness.agents().map((agent) => agent.invocationId);
    expect(new Set(ids).size).toBe(2);
    for (const agent of harness.agents()) {
      await waitFor(() => !isAlive(agent.pid), "fake-agent exit");
    }
  });
});

describe("activity e2e: subscriber reload recovery", () => {
  it("re-subscribing mid-invocation replays exactly and dedupes by seq", async () => {
    const harness = await startHarness({ scenarios: ["activity"] });
    const sessionID = "ses_e2e_reload";

    const firstTui = createStoreTui(harness.server.store, sessionID);
    const firstClient = createActivityClient(firstTui.context);
    await firstClient.ready;

    const pending = harness.execute({ task: "reload me" }, harness.context(sessionID));

    // Deliver live events to the first subscriber, then "kill" it mid-turn.
    const detachFirst = harness.subscribe((event) => firstTui.emit(event));
    await waitFor(
      () =>
        JSON.stringify(firstClient.state().invocations).includes("Activity alpha beta."),
      "the first subscriber to see the coalesced text",
    );
    detachFirst();
    firstClient.dispose();
    expect(firstTui.subscriberCount()).toBe(0);

    // A reloaded subscriber hydrates from the real snapshot and continues live.
    const secondTui = createStoreTui(harness.server.store, sessionID);
    const detachSecond = harness.subscribe((event) => secondTui.emit(event));
    const secondClient = createActivityClient(secondTui.context);
    await secondClient.ready;
    const midModel = secondClient.state().selected;
    expect(midModel).toBeDefined();
    const midSeq = midModel?.lastSeq ?? 0;
    expect(midSeq).toBeGreaterThan(0);

    const result = await pending;
    expect(result.metadata).toMatchObject({ status: "completed" });
    detachSecond();

    const agent = harness.agents()[0];
    if (agent === undefined) throw new Error("the fake agent was never spawned");
    const invocationId = agent.invocationId;
    const snapshot = harness.server.store.snapshot(invocationId);
    const st = snapshot as NonNullable<typeof snapshot>;

    const reloaded = modelOf(secondClient, invocationId);
    // Exact, un-duplicated replay: the coalesced chunk and the raw deltas it
    // replaced do not both apply, because seq dedupe drops the overlap.
    expect(reloaded.assistant).toBe("Activity alpha beta. Done.");
    expect(reloaded.finalText).toBe("Activity alpha beta. Done.");
    expect(reloaded.lastSeq).toBe(st.invocation.lastSeq);
    expect(reloaded.status).toBe("completed");
    expect(reloaded.closed).toBe(true);
    expect(reloaded.tools.map((tool) => tool.status)).toEqual(["completed", "completed"]);
    expect(reloaded.plan.at(-1)).toMatchObject({ content: "Run tests", status: "in_progress" });
    expect(reloaded.usage).toMatchObject({ contextUsed: 1234, cost: { amount: 0.42 } });
    expect(st.events.find((event) => event.type === "warning")).toMatchObject({
      message: "Disk almost full: [redacted]",
    });
    expect(reloaded.permissions.at(-1)).toMatchObject({ state: "approved" });
    expect(reloaded.historyExpired).toBe(false);
    expect(JSON.stringify(reloaded)).not.toContain(THOUGHT_MARKER);
    expect(JSON.stringify(reloaded)).not.toContain(CANARY_SECRET);
    secondClient.dispose();

    // A further reload after completion yields the same model from the store.
    const thirdTui = createStoreTui(harness.server.store, sessionID);
    const thirdClient = createActivityClient(thirdTui.context);
    await thirdClient.ready;
    const reloadedAgain = modelOf(thirdClient, invocationId);
    expect(reloadedAgain.lastSeq).toBe(reloaded.lastSeq);
    expect(reloadedAgain.assistant).toBe(reloaded.assistant);
    expect(reloadedAgain.finalText).toBe(reloaded.finalText);
    expect(reloadedAgain.plan).toEqual(reloaded.plan);
    expect(reloadedAgain.tools).toEqual(reloaded.tools);
    expect(reloadedAgain.permissions).toEqual(reloaded.permissions);
    expect(reloadedAgain.usage).toEqual(reloaded.usage);
    expect(reloadedAgain.errors).toEqual(reloaded.errors);
    thirdClient.dispose();

    await waitFor(() => !isAlive(agent.pid), "fake-agent exit");
  });

  it("falls back to the latest retained snapshot when history expired", async () => {
    const harness = await startHarness({ scenarios: ["activity"] });
    const store = harness.server.store;

    // 251 events take the default ring past its 200-event bound.
    store.begin({ invocationId: "inv_expired", opencodeSessionID: "ses_expired" });
    for (let index = 0; index < 250; index += 1) {
      store.append("inv_expired", {
        invocationId: "inv_expired",
        at: index,
        type: "assistant_chunk",
        delta: `event-${index} `,
      });
    }
    store.append("inv_expired", {
      invocationId: "inv_expired",
      at: 250,
      type: "completed",
      stopReason: "end_turn",
    });

    const snapshot = store.snapshot("inv_expired");
    const st = snapshot as NonNullable<typeof snapshot>;
    expect(st.events).toHaveLength(DEFAULT_MAX_EVENTS);
    expect(st.events[0]?.seq).toBe(52);
    expect(st.invocation.lastSeq).toBe(251);
    expect(store.eventsAfter("inv_expired", 1)).toHaveLength(DEFAULT_MAX_EVENTS);
    expect(store.eventsAfter("inv_expired", 1)[0]?.seq).toBe(52);

    const tui = createStoreTui(store, "ses_expired");
    const client = createActivityClient(tui.context);
    await client.ready;
    const model = modelOf(client, "inv_expired");
    expect(tui.calls()).toContain(`rpc:${VIBE_ACTIVITY_RPC_ID}`);
    expect(model.historyExpired).toBe(true);
    expect(model.lastSeq).toBe(251);
    expect(model.status).toBe("completed");
    expect(model.closed).toBe(true);
    // The retained window is what renders: the first 51 seqs are gone.
    expect(model.assistant.startsWith("event-51 ")).toBe(true);
    expect(model.assistant).toContain("event-249 ");
    expect(model.assistant).not.toContain("event-0 ");
    client.dispose();
  });
});

describe("activity e2e: tool_call_update diff storm", () => {
  it("keeps a cumulative diff flood ordered, correct and bounded", async () => {
    const harness = await startHarness({ scenarios: ["storm"] });
    const sessionID = "ses_e2e_storm";
    const result = await harness.execute(
      { task: "run the storm scenario" },
      harness.context(sessionID),
    );
    expect(result.metadata).toMatchObject({ status: "completed" });

    const agent = harness.agents()[0];
    if (agent === undefined) throw new Error("the fake agent was never spawned");
    const published = harness.published();
    const snapshot = harness.server.store.snapshot(agent.invocationId);
    expect(snapshot).not.toBeNull();
    const stormSnapshot = snapshot as NonNullable<typeof snapshot>;

    // The store keeps the uncoalesced flood - 40 in-progress updates plus the
    // completed one - so coalescing can be checked against it; the broadcast
    // carries that run merged last-wins into one to 41 emissions (F4b).
    const flood = storedUpdates(stormSnapshot.events, "tc-storm-1");
    expect(flood).toHaveLength(41);
    const diffs = flood.map(
      (event) => (event as unknown as { diff: Record<string, unknown> }).diff,
    );
    const updates = published.filter((event) => event.type === "tool_updated");
    const completed = published.filter((event) => event.type === "tool_completed");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates.length).toBeLessThanOrEqual(41);
    expect(completed).toHaveLength(1);

    // Last-wins: the final broadcast update is byte-identical to the store's
    // last per-update event, so the panel still ends on the final cumulative
    // diff; only the superseded intermediate payloads are dropped.
    const lastUpdate = updates.at(-1) as WireActivityEvent;
    const floodSeqs = flood.map((event) => event.seq);
    expect(lastUpdate.seq).toBe(floodSeqs.at(-1));
    expect(JSON.stringify(lastUpdate)).toBe(JSON.stringify(flood.at(-1)));
    let cursor = -1;
    for (const event of updates) {
      const found = floodSeqs.indexOf(event.seq, cursor + 1);
      expect(found).toBeGreaterThan(-1);
      cursor = found;
    }

    // 1. The broadcast is seq-ordered and tagged, and the coalesced tail is an
    //    ascending subsequence of the store flood, so nothing is reordered.
    expect(published[0]?.seq).toBe(1);
    for (let index = 1; index < published.length; index += 1) {
      expect(published[index]?.seq).toBeGreaterThan(published[index - 1]?.seq as number);
    }
    for (const event of published) {
      expect(event.invocationId).toBe(agent.invocationId);
      expect(event.opencodeSessionID).toBe(sessionID);
    }

    // 2. Every per-update diff names the same tool call and path
    //    (separator-agnostic).
    for (const diff of diffs) {
      expect(typeof diff["path"]).toBe("string");
      expect(String(diff["path"]).endsWith("storm.ts")).toBe(true);
    }
    expect(
      flood.every((event) => (event as unknown as { toolCallId: string }).toolCallId === "tc-storm-1"),
    ).toBe(true);

    // 3. The unchanged pairs (every fourth update) report 0/0 and carry the same
    //    text on both sides; the cumulative pairs add exactly one line each (the
    //    first one appends to an empty file, which counts every line).
    let unchanged = 0;
    let added = 0;
    diffs.forEach((diff, index) => {
      const oldText = diff["oldText"] as string | null;
      const newText = diff["newText"] as string;
      if (oldText === newText) {
        unchanged += 1;
        expect(diff).toMatchObject({ added: 0, removed: 0 });
        return;
      }
      const expectedAdded = index === 0 ? 2 : 1;
      expect(diff).toMatchObject({ added: expectedAdded, removed: 0 });
      added += expectedAdded;
    });
    expect(unchanged).toBe(10);
    // 41 diffs - 10 unchanged = 31 counted, one of which counts 2 lines.
    expect(added).toBe(32);

    // 4. The completed update is the last diff and adds one real line, so both
    //    counting paths (Myers in the mapper, line maps in the run log) agree.
    const terminalDiff = diffs[diffs.length - 1] as Record<string, unknown>;
    expect(terminalDiff).toMatchObject({ added: 1, removed: 0 });
    expect(String(terminalDiff["newText"]).startsWith(String(terminalDiff["oldText"]))).toBe(true);

    // 5. The store kept the storm without evicting the turn's own events, and the
    //    fake agent recorded the scenario it ran.
    expect(stormSnapshot.invocation).toMatchObject({ status: "completed", closed: true });
    expect(stormSnapshot.events.length).toBeLessThan(DEFAULT_MAX_EVENTS);
    expect(stormSnapshot.events.at(-1)?.type).toBe("completed");
    const fakeEvents = readJsonl<FakeEvent>(harness.logs()[0]?.eventsPath as string);
    expect(fakeEvents).toContainEqual(
      expect.objectContaining({ event: "storm_sent", updates: 41, unchangedPairs: 10, lines: 30 }),
    );

    // 6. The delegation report shows the final verified delta for the file.
    const report = typeof result.content === "string" ? result.content : "";
    expect(report).toContain("verified by ACP diff content: 1");
    expect(report).toContain("approx +1 -0");

    // 7. No orphan fake agent.
    await waitFor(() => !isAlive(logsPid(harness)), "fake-agent exit");
  });
});

describe("activity e2e: bounds", () => {
  it("keeps the locked defaults and applies them to the real server store", async () => {
    expect(DEFAULT_MAX_EVENTS).toBe(200);
    expect(DEFAULT_MAX_INVOCATIONS).toBe(50);
    expect(DEFAULT_MAX_TOTAL_BYTES).toBe(33_554_432);
    expect(DEFAULT_RETENTION_MS).toBe(15 * 60_000);

    const harness = await startHarness({ scenarios: ["activity"] });
    const store = harness.server.store;

    // Ring bound on the store the execute path uses: 250 appends -> 200 kept.
    store.begin({ invocationId: "inv_ring", opencodeSessionID: "ses_ring" });
    for (let index = 0; index < 250; index += 1) {
      store.append("inv_ring", {
        invocationId: "inv_ring",
        at: index,
        type: "assistant_chunk",
        delta: `ring-${index}`,
      });
    }
    const ring = store.snapshot("inv_ring");
    const ringSnapshot = ring as NonNullable<typeof ring>;
    expect(ringSnapshot.events).toHaveLength(DEFAULT_MAX_EVENTS);
    expect(ringSnapshot.events[0]?.seq).toBe(51);
    expect(ringSnapshot.invocation.lastSeq).toBe(250);

    // Closed-retention defaults: a closed record is swept after 15 min while an
    // active record is kept (injected clock/timers, real retention constant).
    const manual = createManualTimers();
    const retention = new ActivityStore({ timers: manual.timers, now: manual.now });
    retention.begin({ invocationId: "closed", opencodeSessionID: "ses_retention" });
    retention.append("closed", {
      invocationId: "closed",
      at: 1,
      type: "completed",
      stopReason: "end_turn",
    });
    retention.begin({ invocationId: "active", opencodeSessionID: "ses_retention" });
    retention.append("active", {
      invocationId: "active",
      at: 2,
      type: "assistant_chunk",
      delta: "still running",
    });

    manual.advance(DEFAULT_RETENTION_MS - 1);
    manual.fireAll();
    expect(retention.has("closed")).toBe(true);
    manual.advance(2);
    manual.fireAll();
    expect(retention.has("closed")).toBe(false);
    expect(retention.has("active")).toBe(true);
    retention.dispose();
  });
});
