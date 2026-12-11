import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Result, ToolContext } from "@opencode/plugin/promise/tool";
import type { PendingPermission, VibeAgent, VibeCoreOptions } from "opencode-acp-client/vibe";
import { createExecute, DEFAULT_EXECUTION_TIMEOUT_MS } from "../../src/execute.js";
import { createSemaphore } from "../../src/semaphore.js";
import { createManualTimers, type ManualTimers } from "../helpers/manual-timers.js";

const TMP_ROOT = "/tmp/opencode";
const PLUGIN_DIR = "/plugin/install/dir";
const created: string[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(TMP_ROOT, "exec-unit-"));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface ContextFixture {
  readonly context: ToolContext;
  readonly progress: ReturnType<typeof vi.fn>;
  readonly abort: AbortController;
}

function makeToolContext(): ContextFixture {
  const abort = new AbortController();
  const progress = vi.fn(async () => undefined);
  return {
    abort,
    progress,
    context: {
      sessionID: "ses_test",
      agent: "build",
      messageID: "msg_1",
      id: "call_1",
      signal: abort.signal,
      progress,
    } as unknown as ToolContext,
  };
}

interface PluginFixture {
  readonly assert: ReturnType<typeof vi.fn>;
  readonly sessionGet: ReturnType<typeof vi.fn>;
  readonly ctx: Parameters<typeof createExecute>[0]["ctx"];
}

function makePluginContext(project: string): PluginFixture {
  const assert = vi.fn(async () => undefined);
  const sessionGet = vi.fn(async () => ({ location: { directory: project } }));
  return {
    assert,
    sessionGet,
    // The plugin-instance location must never be used as the workspace.
    ctx: {
      location: { directory: PLUGIN_DIR },
      session: { get: sessionGet },
      permission: { assert },
    } as unknown as Parameters<typeof createExecute>[0]["ctx"],
  };
}

interface AgentHarness {
  readonly createAgent: ReturnType<typeof vi.fn>;
  readonly agent: {
    ledger: { agentInfo: { name: string; version: string } };
    processManager: { killAllSync: () => number };
    createSession: ReturnType<typeof vi.fn>;
    setModel: ReturnType<typeof vi.fn>;
    runTask: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
  readonly options: () => VibeCoreOptions;
}

function makeAgent(
  runTask: (options: VibeCoreOptions, signal: AbortSignal) => Promise<{ stopReason: string; durationMs: number }>,
): AgentHarness {
  let captured: VibeCoreOptions | undefined;
  const agent = {
    ledger: { agentInfo: { name: "fake-vibe", version: "0.0.0-test" } },
    processManager: { killAllSync: () => 0 },
    createSession: vi.fn(async () => ({ sessionId: "sess-fake-1", cwd: "x" })),
    setModel: vi.fn(async (model: string) => ({
      id: "model",
      name: "Model",
      type: "select",
      value: model,
    })),
    runTask: vi.fn(async (_prompt: string, opts: { signal?: AbortSignal }) =>
      runTask(captured as VibeCoreOptions, opts.signal ?? new AbortController().signal),
    ),
    dispose: vi.fn(async () => undefined),
  };
  const createAgent = vi.fn(async (options: VibeCoreOptions) => {
    captured = options;
    return agent as unknown as VibeAgent;
  });
  return { createAgent, agent, options: () => captured as VibeCoreOptions };
}

interface RunOptions {
  readonly project: string;
  readonly agent: AgentHarness;
  readonly manual?: ManualTimers;
  readonly timers?: { set: (cb: () => void, ms: number) => unknown; clear: (h: unknown) => void };
  readonly setDelays?: number[];
  readonly executionTimeoutMs?: number;
  readonly permissionTimeoutMs?: number;
  readonly semaphore?: ReturnType<typeof createSemaphore>;
}

async function run(input: unknown, fixture: RunOptions) {
  const tool = makeToolContext();
  const plugin = makePluginContext(fixture.project);
  const untrack = vi.fn();
  const trackProcessManager = vi.fn(() => untrack);
  const manual = fixture.manual ?? createManualTimers();
  const timers =
    fixture.timers ??
    ({
      set: (callback: () => void, ms: number) => {
        fixture.setDelays?.push(ms);
        return manual.timers.set(callback, ms);
      },
      clear: (handle: unknown) => manual.timers.clear(handle),
    } as const);
  const execute = createExecute({
    ctx: plugin.ctx,
    semaphore: fixture.semaphore ?? createSemaphore(1),
    trackProcessManager,
    createAgent: fixture.agent.createAgent as unknown as (
      options: VibeCoreOptions,
    ) => Promise<VibeAgent>,
    timers,
    now: manual.now,
    executionTimeoutMs: fixture.executionTimeoutMs ?? 600_000,
    permissionTimeoutMs: fixture.permissionTimeoutMs ?? 10_000,
  });
  return {
    result: await execute(input, tool.context),
    tool,
    plugin,
    manual,
    untrack,
    trackProcessManager,
  };
}

function text(result: Result): string {
  return typeof result.content === "string" ? result.content : "";
}

function resolved(): { stopReason: string; durationMs: number } {
  return { stopReason: "end_turn", durationMs: 5 };
}

function request(): PendingPermission {
  return {
    id: "req_1",
    sessionId: "sess-fake-1",
    toolCall: { toolCallId: "tc-perm-1", title: "Execute: rm -rf build", name: "shell", kind: "execute" },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
    dangerous: true,
    receivedAt: 0,
  } as PendingPermission;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}

describe("createExecute: happy path and identity", () => {
  it("runs the session workspace, reports completed and disposes exactly once", async () => {
    const project = makeProject();
    const agent = makeAgent(async () => resolved());
    const { result, plugin, untrack, trackProcessManager, tool } = await run({ task: "do it" }, { project, agent });

    expect(plugin.sessionGet).toHaveBeenCalledWith({ sessionID: "ses_test" });
    expect(agent.options().projectDir).toBe(realpathSync(project));
    // Phase 0 R4: delegate children advertise no client fs/terminal.
    expect(agent.options().handlers).toEqual({ fs: false, terminal: false });
    expect(agent.options().projectDir).not.toBe(PLUGIN_DIR);
    expect(trackProcessManager).toHaveBeenCalledWith(agent.agent.processManager);
    expect(untrack).toHaveBeenCalledTimes(1);
    expect(agent.agent.dispose).toHaveBeenCalledTimes(1);
    expect(result.metadata).toMatchObject({ status: "completed" });
    expect(text(result)).toContain(`cwd: ${realpathSync(project)}`);
    expect(text(result)).toContain("vibe: fake-vibe 0.0.0-test");
    // First and final progress statuses only carry the documented key.
    for (const call of tool.progress.mock.calls) {
      expect(Object.keys(call[0] as Record<string, unknown>)).toEqual(["status"]);
    }
    expect(tool.progress).toHaveBeenCalledWith({ status: "Vibe completed" });
  });

  it("emits a throttled progress burst from streamed updates", async () => {
    const project = makeProject();
    const agent = makeAgent(async (options) => {
      for (let index = 0; index < 200; index += 1) {
        options.onEvent?.({
          sessionId: "sess-fake-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `chunk ${index}` } },
        } as never);
      }
      return resolved();
    });
    const { result, tool } = await run({ task: "stream" }, { project, agent });

    expect(result.metadata).toMatchObject({ status: "completed" });
    // start + one throttled text + final; the exact 200-chunk burst is bounded.
    expect(tool.progress.mock.calls.length).toBeLessThanOrEqual(4);
    for (const call of tool.progress.mock.calls) {
      expect(Object.keys(call[0] as Record<string, unknown>)).toEqual(["status"]);
    }
  });

  it("carries verified diffs and reported-only paths into the report", async () => {
    const project = makeProject();
    const agent = makeAgent(async (options) => {
      options.onEvent?.({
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
      options.onEvent?.({
        sessionId: "sess-fake-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-2",
          title: "Edit b.ts",
          kind: "edit",
          status: "in_progress",
          locations: [{ path: "/project/b.ts" }],
        },
      } as never);
      options.onEvent?.({
        sessionId: "sess-fake-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ type: "diff", path: "/project/a.ts", oldText: "a\n", newText: "b\n" }],
        },
      } as never);
      return resolved();
    });
    const { result } = await run({ task: "edit" }, { project, agent });

    expect(text(result)).toContain("verified by ACP diff content: 1");
    expect(text(result)).toContain("reported by Vibe without a diff: 1");
    expect(text(result)).toContain("/project/b.ts");
  });

  it("rejects invalid input before any session lookup or agent creation", async () => {
    const project = makeProject();
    const agent = makeAgent(async () => resolved());
    const tool = makeToolContext();
    const plugin = makePluginContext(project);
    const execute = createExecute({
      ctx: plugin.ctx,
      semaphore: createSemaphore(1),
      trackProcessManager: () => () => undefined,
      createAgent: agent.createAgent as never,
    });

    await expect(execute({}, tool.context)).rejects.toThrow(/requires a non-empty 'task'/);
    await expect(execute({ task: "x", timeoutMs: 1 }, tool.context)).rejects.toThrow(/integer between 1000/);
    await expect(execute({ task: "x", cwd: 5 }, tool.context)).rejects.toThrow(/'cwd' must be a string/);
    await expect(execute({ task: "x", model: 5 }, tool.context)).rejects.toThrow(
      /'model' must be a non-empty string/,
    );
    await expect(execute({ task: "x", model: "" }, tool.context)).rejects.toThrow(
      /'model' must be a non-empty string/,
    );
    await expect(
      execute({ task: "x", model: "x".repeat(201) }, tool.context),
    ).rejects.toThrow(/'model' must be a non-empty string/);
    await expect(
      execute({ task: "x", model: "bad\nalias" }, tool.context),
    ).rejects.toThrow(/'model' must be a non-empty string/);
    expect(plugin.sessionGet).not.toHaveBeenCalled();
    expect(agent.createAgent).not.toHaveBeenCalled();
  });
});

describe("createExecute: model selection", () => {
  it("selects the requested model before the prompt and reports it", async () => {
    const project = makeProject();
    const agent = makeAgent(async () => resolved());
    const { result } = await run({ task: "run", model: "fake-model-b" }, { project, agent });

    expect(agent.agent.setModel).toHaveBeenCalledTimes(1);
    expect(agent.agent.setModel).toHaveBeenCalledWith("fake-model-b");
    expect(agent.agent.setModel.mock.invocationCallOrder[0]).toBeLessThan(
      agent.agent.runTask.mock.invocationCallOrder[0] ?? Infinity,
    );
    expect(result.metadata).toMatchObject({ status: "completed" });
    expect(text(result)).toContain("model: fake-model-b");
  });

  it("does not touch model selection when model is omitted", async () => {
    const project = makeProject();
    const agent = makeAgent(async () => resolved());
    const { result } = await run({ task: "run" }, { project, agent });

    expect(agent.agent.setModel).not.toHaveBeenCalled();
    expect(result.metadata).toMatchObject({ status: "completed" });
    expect(text(result)).not.toContain("\nmodel:");
  });

  it("fails before the prompt when the agent rejects the model alias", async () => {
    const project = makeProject();
    const agent = makeAgent(async () => resolved());
    agent.agent.setModel.mockRejectedValue(
      new Error("unknown model 'nope' for session sess-fake-1; advertised models: fake-model-a"),
    );
    const { result } = await run({ task: "run", model: "nope" }, { project, agent });

    expect(result.metadata).toMatchObject({ status: "failed" });
    expect(agent.agent.runTask).not.toHaveBeenCalled();
    expect(text(result)).toContain("unknown model 'nope'");
    expect(text(result)).not.toContain("\nmodel:");
  });
});

describe("createExecute: permission bridge wiring", () => {
  it("allows once, optionally through the bridge, with save: [] and the tool identity", async () => {
    const project = makeProject();
    const agent = makeAgent(async (options) => {
      const decision = await options.permissionHandler?.(request());
      return decision?.kind === "allow_once" ? resolved() : { stopReason: "refusal", durationMs: 1 };
    });
    const { result, plugin } = await run({ task: "run" }, { project, agent });

    expect(plugin.assert).toHaveBeenCalledTimes(1);
    expect(plugin.assert.mock.calls[0]?.[0]).toMatchObject({
      sessionID: "ses_test",
      agent: "build",
      action: "shell",
      resources: ["Execute: rm -rf build"],
      save: [],
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    });
    expect(result.metadata).toMatchObject({ status: "completed" });
  });

  it("reports a refusal as failed (a denial is never a success)", async () => {
    const project = makeProject();
    const agent = makeAgent(async (options) => {
      await options.permissionHandler?.(request());
      return { stopReason: "refusal", durationMs: 1 };
    });
    const plugin = makePluginContext(project);
    plugin.assert.mockRejectedValue(new Error("denied by user"));
    const tool = makeToolContext();
    const execute = createExecute({
      ctx: plugin.ctx,
      semaphore: createSemaphore(1),
      trackProcessManager: () => () => undefined,
      createAgent: agent.createAgent as never,
    });

    const result = await execute({ task: "run" }, tool.context);
    expect(result.metadata).toMatchObject({ status: "failed" });
    expect(text(result)).toContain("stop reason: refusal");
    expect(plugin.assert).toHaveBeenCalledTimes(1);
  });
});

describe("createExecute: two clocks", () => {
  it("pauses the execution cap while a permission is pending and re-arms the untouched budget", async () => {
    const project = makeProject();
    const delays: number[] = [];
    const manual = createManualTimers();
    let resolveAssert: (() => void) | null = null;
    const agent = makeAgent(async (options) => {
      const decision = await options.permissionHandler?.(request());
      return decision?.kind === "allow_once" ? resolved() : { stopReason: "refusal", durationMs: 1 };
    });
    const plugin = makePluginContext(project);
    plugin.assert.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAssert = resolve;
        }),
    );
    const tool = makeToolContext();
    const execute = createExecute({
      ctx: plugin.ctx,
      semaphore: createSemaphore(1),
      trackProcessManager: () => () => undefined,
      createAgent: agent.createAgent as never,
      timers: {
        set: (callback: () => void, ms: number) => {
          delays.push(ms);
          return manual.timers.set(callback, ms);
        },
        clear: (handle: unknown) => manual.timers.clear(handle),
      },
      now: manual.now,
      executionTimeoutMs: DEFAULT_EXECUTION_TIMEOUT_MS,
      permissionTimeoutMs: 300_000,
    });

    const pending = execute({ task: "run" }, tool.context);
    await waitFor(() => resolveAssert !== null);

    // While the approval is pending only the permission timer is armed; the
    // 600 s execution cap is cleared, so it cannot fire during the wait.
    expect(delays).toEqual([600_000, 300_000]);
    expect(manual.delays()).toEqual([300_000]);

    manual.advance(300_000); // the user thought for 300 s
    manual.fireDelay(300_000); // permission timeout -> deny
    await waitFor(() => resolveAssert !== null);
    const result = await pending;

    expect(result.metadata).toMatchObject({ status: "failed" });
    // Re-armed with the full 600 s, not the remaining 300 s: waiting is free.
    expect(delays.at(-1)).toBe(600_000);
  });

  it("fires the execution cap, aborts through the linked signal and reports the timeout", async () => {
    const project = makeProject();
    const manual = createManualTimers();
    const agent = makeAgent(
      async (_options, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const tool = makeToolContext();
    const plugin = makePluginContext(project);
    const execute = createExecute({
      ctx: plugin.ctx,
      semaphore: createSemaphore(1),
      trackProcessManager: () => () => undefined,
      createAgent: agent.createAgent as never,
      timers: manual.timers,
      now: manual.now,
      executionTimeoutMs: 1_000,
    });

    const pending = execute({ task: "run", timeoutMs: 1_000 }, tool.context);
    await waitFor(() => manual.delays().includes(1_000));
    manual.fireDelay(1_000);
    const result = await pending;

    expect(result.metadata).toMatchObject({ status: "failed" });
    expect(text(result)).toContain("reason: execution timeout after 1000 ms");
    expect(agent.agent.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("createExecute: cancellation and failure", () => {
  it("maps a caller abort to cancelled with the finally dispose still running", async () => {
    const project = makeProject();
    const agent = makeAgent(
      async (_options, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const tool = makeToolContext();
    const plugin = makePluginContext(project);
    const execute = createExecute({
      ctx: plugin.ctx,
      semaphore: createSemaphore(1),
      trackProcessManager: () => () => undefined,
      createAgent: agent.createAgent as never,
      timers: createManualTimers().timers,
    });

    const pending = execute({ task: "run" }, tool.context);
    await waitFor(() => agent.agent.runTask.mock.calls.length === 1);
    tool.abort.abort();
    const result = await pending;

    expect(result.metadata).toMatchObject({ status: "cancelled" });
    expect(text(result)).toContain("reason: cancelled by the caller");
    expect(agent.agent.dispose).toHaveBeenCalledTimes(1);
  });

  it("releases the slot when createVibeAgent itself throws (T3 locked shape)", async () => {
    const project = makeProject();
    const semaphore = createSemaphore(1);
    const failing = makeAgent(async () => resolved());
    failing.createAgent.mockImplementation(async () => {
      throw new Error("vibe-acp not found on PATH");
    });
    const healthy = makeAgent(async () => resolved());
    const tool = makeToolContext();
    const plugin = makePluginContext(project);

    const make = (agent: AgentHarness) =>
      createExecute({
        ctx: plugin.ctx,
        semaphore,
        trackProcessManager: () => () => undefined,
        createAgent: agent.createAgent as never,
        timers: createManualTimers().timers,
      });

    const first = await make(failing)({ task: "first" }, tool.context);
    expect(first.metadata).toMatchObject({ status: "failed" });
    expect(text(first)).toContain("vibe-acp not found on PATH");

    // A held slot would deadlock this second call until the 30 s test timeout.
    const second = await make(healthy)({ task: "second" }, tool.context);
    expect(second.metadata).toMatchObject({ status: "completed" });
  });

  it("a throwing dispose still releases the slot (teardown cannot leak it)", async () => {
    const project = makeProject();
    const semaphore = createSemaphore(1);
    const agent = makeAgent(async () => resolved());
    agent.agent.dispose.mockRejectedValue(new Error("kill ladder failed"));
    const tool = makeToolContext();
    const plugin = makePluginContext(project);
    const execute = createExecute({
      ctx: plugin.ctx,
      semaphore,
      trackProcessManager: () => () => undefined,
      createAgent: agent.createAgent as never,
      timers: createManualTimers().timers,
    });

    const result = await execute({ task: "run" }, tool.context);
    expect(result.metadata).toMatchObject({ status: "completed" });

    let secondGranted = false;
    await Promise.race([
      semaphore.acquire().then((release) => {
        secondGranted = true;
        release();
      }),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
    expect(secondGranted).toBe(true);
  });
});
