/**
 * Activity publishing through the real execute path (plan
 * 20261125-vibe-live-activity, w5).
 *
 * Failure modes covered: onActivity replacing or bypassing the existing onEvent
 * wiring; a wire event before its seq tag; `cancelling` missing on abort or
 * arriving after the terminal event; a record left open after completion; late
 * appends after the terminal reaching the publisher; an emit rejection changing
 * the tool result; a changed result schema or a leaked concurrency slot.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Result, ToolContext } from "@opencode/plugin/promise/tool";
import type { ActivityEvent, VibeAgent, VibeCoreOptions } from "opencode-acp-client/vibe";
import { ActivityPublisher } from "../../src/activity/publisher.js";
import { ActivityStore } from "../../src/activity/store.js";
import { createExecute } from "../../src/execute.js";
import { createSemaphore } from "../../src/semaphore.js";
import { createManualTimers } from "../helpers/manual-timers.js";

const TMP_ROOT = "/tmp/opencode";
const PLUGIN_DIR = "/plugin/install/dir";
const HOST_SESSION = "ses_test";
const INVOCATION = "inv-exec-1";
const created: string[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(TMP_ROOT, "exec-activity-"));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  readonly store: ActivityStore;
  readonly published: ActivityEvent[];
  readonly execute: (input: unknown, context: ToolContext) => Promise<Result>;
  readonly context: ToolContext;
  readonly abort: AbortController;
  readonly progress: ReturnType<typeof vi.fn>;
  readonly options: () => VibeCoreOptions;
  readonly agent: {
    readonly runTask: ReturnType<typeof vi.fn>;
    readonly dispose: ReturnType<typeof vi.fn>;
    readonly processManager: { killAllSync: () => number };
  };
  readonly releasing: () => Promise<void>;
}

interface FixtureOptions {
  /** Runs after the agent exists; receives the captured facade options. */
  readonly runTask?: (options: VibeCoreOptions, signal: AbortSignal) => Promise<{
    stopReason: string;
    durationMs: number;
  }>;
  readonly onCreate?: (options: VibeCoreOptions) => void;
  readonly createError?: Error;
  readonly publisher?: ActivityPublisher;
  /** Simulates a host context without the required session id. */
  readonly omitSessionID?: boolean;
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const project = makeProject();
  const manual = createManualTimers();
  const store = new ActivityStore({ timers: manual.timers, now: manual.now });
  const published: ActivityEvent[] = [];
  const publisher =
    options.publisher ??
    ({
      publish: (event: ActivityEvent) => published.push(event),
      flush: () => undefined,
    } satisfies { publish(event: ActivityEvent): void; flush(): void });

  let captured: VibeCoreOptions | undefined;
  const agent = {
    ledger: { agentInfo: { name: "fake-vibe", version: "0.0.0-test" } },
    processManager: { killAllSync: () => 0 },
    createSession: vi.fn(async () => ({ sessionId: "sess-fake-1", cwd: project })),
    runTask: vi.fn(async (_prompt: string, opts: { signal?: AbortSignal }) => {
      const core = captured as VibeCoreOptions;
      const signal = opts.signal ?? new AbortController().signal;
      return options.runTask === undefined
        ? { stopReason: "end_turn", durationMs: 5 }
        : options.runTask(core, signal);
    }),
    dispose: vi.fn(async () => undefined),
  };
  const createAgent = vi.fn(async (core: VibeCoreOptions) => {
    captured = core;
    options.onCreate?.(core);
    if (options.createError !== undefined) throw options.createError;
    return agent as unknown as VibeAgent;
  });

  const abort = new AbortController();
  const progress = vi.fn(async () => undefined);
  const context = {
    sessionID: options.omitSessionID === true ? undefined : HOST_SESSION,
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: abort.signal,
    progress,
  } as unknown as ToolContext;

  const semaphore = createSemaphore(1);
  const execute = createExecute({
    ctx: {
      location: { directory: PLUGIN_DIR },
      session: { get: vi.fn(async () => ({ location: { directory: project } })) },
      permission: { assert: vi.fn(async () => undefined) },
    } as unknown as Parameters<typeof createExecute>[0]["ctx"],
    semaphore,
    trackProcessManager: () => () => undefined,
    createAgent: createAgent as unknown as (
      core: VibeCoreOptions,
    ) => Promise<VibeAgent>,
    timers: manual.timers,
    now: manual.now,
    activity: { store, publisher },
  });

  return {
    store,
    published,
    execute,
    context,
    abort,
    progress,
    options: () => captured as VibeCoreOptions,
    agent,
    // A second acquire resolving proves the finally released the only slot.
    releasing: async (): Promise<void> => {
      const release = await semaphore.acquire();
      release();
    },
  };
}

function invocationStarted(): ActivityEvent {
  return { invocationId: INVOCATION, at: 1, type: "invocation_started" };
}

function chunk(delta: string): ActivityEvent {
  return { invocationId: INVOCATION, at: 2, type: "assistant_chunk", delta };
}

describe("execute: activity wiring is additive", () => {
  it("offers onActivity next to the untouched onEvent -> runLog/progress path", async () => {
    const fixture = makeFixture({
      runTask: async (core) => {
        // The existing consumer still receives the raw ACP update and feeds the
        // report; activity is a second, independent sink.
        expect(typeof core.onActivity).toBe("function");
        expect(typeof core.onEvent).toBe("function");
        core.onEvent?.({
          sessionId: "sess-fake-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "Edit a.ts",
            kind: "edit",
            status: "in_progress",
            locations: [{ path: "/project/a.ts" }],
          },
        } as never);
        core.onEvent?.({
          sessionId: "sess-fake-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-1",
            status: "completed",
            content: [{ type: "diff", path: "/project/a.ts", oldText: "a\n", newText: "b\n" }],
          },
        } as never);
        return { stopReason: "end_turn", durationMs: 5 };
      },
    });
    const result = await fixture.execute({ task: "do it" }, fixture.context);

    expect(String(result.content)).toContain("verified by ACP diff content: 1");
    expect(fixture.progress).toHaveBeenCalledWith({ status: "Vibe completed" });
  });

  it("offers no onActivity when activity publishing is not wired", async () => {
    const project = makeProject();
    const manual = createManualTimers();
    let captured: VibeCoreOptions | undefined;
    const execute = createExecute({
      ctx: {
        location: { directory: PLUGIN_DIR },
        session: { get: vi.fn(async () => ({ location: { directory: project } })) },
        permission: { assert: vi.fn(async () => undefined) },
      } as unknown as Parameters<typeof createExecute>[0]["ctx"],
      semaphore: createSemaphore(1),
      trackProcessManager: () => () => undefined,
      createAgent: (async (core: VibeCoreOptions) => {
        captured = core;
        return {
          ledger: { agentInfo: { name: "fake-vibe", version: "0.0.0-test" } },
          processManager: { killAllSync: () => 0 },
          createSession: async () => ({ sessionId: "sess-1", cwd: project }),
          runTask: async () => ({ stopReason: "end_turn", durationMs: 1 }),
          dispose: async () => undefined,
        } as unknown as VibeAgent;
      }) as never,
      timers: manual.timers,
      now: manual.now,
    });

    await execute({ task: "do it" }, {
      sessionID: HOST_SESSION,
      agent: "build",
      messageID: "msg_1",
      id: "call_1",
      signal: new AbortController().signal,
      progress: async () => undefined,
    } as unknown as ToolContext);

    expect(captured?.onActivity).toBeUndefined();
  });

  it("publishes seq-tagged events with the invocation and host session ids", async () => {
    const fixture = makeFixture({
      onCreate: (core) => core.onActivity?.(invocationStarted()),
    });
    await fixture.execute({ task: "do it" }, fixture.context);

    expect(fixture.published[0]).toMatchObject({
      invocationId: INVOCATION,
      opencodeSessionID: HOST_SESSION,
      seq: 1,
      type: "invocation_started",
    });
    // The synthesized terminal (the facade emitted none here) closes the record.
    const terminal = fixture.published.at(-1);
    expect(terminal).toMatchObject({ type: "completed", stopReason: "end_turn" });
    expect(fixture.store.snapshot(INVOCATION)?.invocation).toMatchObject({
      status: "completed",
      closed: true,
      opencodeSessionID: HOST_SESSION,
    });
  });
});

describe("execute: cancellation", () => {
  it("reports the cancelling status before the terminal cancelled event", async () => {
    let statusAtAbort: string | undefined;
    const fixture = makeFixture({
      onCreate: (core) => core.onActivity?.(invocationStarted()),
      runTask: (core, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              // The tool's own cancel listener was registered before this one,
              // so the live status must already read `cancelling` here.
              statusAtAbort = fixture.store.snapshot(INVOCATION)?.invocation.status;
              core.onActivity?.({ invocationId: INVOCATION, at: 3, type: "cancelled" });
              resolve({ stopReason: "cancelled", durationMs: 5 });
            },
            { once: true },
          );
        }),
    });

    const pending = fixture.execute({ task: "run" }, fixture.context);
    await vi.waitFor(() => {
      expect(fixture.agent.runTask).toHaveBeenCalledTimes(1);
    });
    fixture.abort.abort();
    const result = await pending;

    expect(statusAtAbort).toBe("cancelling");
    expect(result.metadata).toMatchObject({ status: "cancelled" });
    const types = fixture.published.map((event) => event.type);
    expect(types.at(-1)).toBe("cancelled");
    expect(types.filter((type) => type === "cancelled")).toHaveLength(1);
  });
});

describe("execute: terminal close and late appends", () => {
  it("closes the record from the result status and drops later events", async () => {
    const fixture = makeFixture({
      onCreate: (core) => core.onActivity?.(invocationStarted()),
    });
    const result = await fixture.execute({ task: "do it" }, fixture.context);
    expect(result.metadata).toMatchObject({ status: "completed" });

    const before = fixture.published.length;
    // The agent's dispose path emits process_exited after the turn closed.
    fixture.options().onActivity?.(chunk("late 1"));
    fixture.options().onActivity?.({
      invocationId: INVOCATION,
      at: 9,
      type: "process_exited",
      code: 0,
      signal: null,
      intentional: true,
    });

    expect(fixture.published).toHaveLength(before);
    expect(fixture.store.snapshot(INVOCATION)?.invocation).toMatchObject({
      closed: true,
      status: "completed",
      lastSeq: 2,
    });
  });

  it("synthesizes a failed terminal when the facade throws before one arrives", async () => {
    const fixture = makeFixture({
      onCreate: (core) => core.onActivity?.(invocationStarted()),
      createError: new Error("vibe-acp not found on PATH"),
    });
    const result = await fixture.execute({ task: "do it" }, fixture.context);

    expect(result.metadata).toMatchObject({ status: "failed" });
    expect(fixture.published.at(-1)).toMatchObject({
      type: "failed",
      message: "vibe-acp not found on PATH",
      invocationId: INVOCATION,
    });
    expect(fixture.store.snapshot(INVOCATION)?.invocation).toMatchObject({
      status: "failed",
      closed: true,
    });
  });
});

describe("execute: fault isolation and unchanged shape", () => {
  it("an emit rejection never changes the tool result", async () => {
    const map = new ActivityPublisher({
      emit: () => Promise.reject(new Error("SchemaError: invalid emit payload")),
    });
    const fixture = makeFixture({
      publisher: map,
      onCreate: (core) => core.onActivity?.(invocationStarted()),
    });
    const result = await fixture.execute({ task: "do it" }, fixture.context);

    expect(result.metadata).toMatchObject({ status: "completed" });
    expect(String(result.content)).toContain("delegation report");
    expect(fixture.store.snapshot(INVOCATION)?.invocation.closed).toBe(true);
    map.dispose();
    await Promise.resolve();
  });

  it("keeps the result schema, disposes once and releases the slot in finally", async () => {
    const fixture = makeFixture();
    const result = await fixture.execute({ task: "do it" }, fixture.context);

    expect(Object.keys(result.metadata ?? {})).toEqual(["status"]);
    expect(typeof result.content).toBe("string");
    expect(fixture.agent.dispose).toHaveBeenCalledTimes(1);
    await expect(fixture.releasing()).resolves.toBeUndefined();
  });

  it("releases the slot when the activity wiring cannot be constructed", async () => {
    const fixture = makeFixture({ omitSessionID: true });
    const result = await fixture.execute({ task: "do it" }, fixture.context);

    expect(result.metadata).toMatchObject({ status: "completed" });
    // No sink was offered, nothing was published, and the only slot came back.
    expect(fixture.options().onActivity).toBeUndefined();
    expect(fixture.published).toHaveLength(0);
    await expect(fixture.releasing()).resolves.toBeUndefined();
  });
});
