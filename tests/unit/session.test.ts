/**
 * Unit tests for the session manager (src/session).
 *
 * The agent side is the SDK agent app connected in-process through two
 * PassThrough pipes, the same pattern as acp-client.test.ts: the wire is real
 * (NDJSON framing, JSON-RPC dispatch) without spawning a subprocess.
 *
 * Each test names the failure it catches: capability gating, session-id mixing,
 * concurrent prompts, a hung cancel, and auth/-32602 error mapping.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import type { ProcessHandle } from "../../src/core/process.js";
import {
  AuthRequiredError,
  CapabilityError,
  ConnectionClosedError,
  PromptIdleTimeoutError,
} from "../../src/core/index.js";
import type { ViewState } from "../../src/core/index.js";
import { AcpClient } from "../../src/acp/index.js";
import { createStateStore, type StateStore } from "../../src/state/index.js";
import {
  AuthError,
  ConfigOptionRejectedError,
  PromptInFlightError,
  SessionError,
  SessionManager,
} from "../../src/session/index.js";

const TMP_ROOT = tmpdir();

interface AgentConfig {
  readonly capabilities?: acp.AgentCapabilities;
  readonly onPrompt?:
    | ((ctx: acp.AgentRequestContext<acp.PromptRequest>) => Promise<acp.PromptResponse>)
    | undefined;
  readonly onCancel?: ((sessionId: string) => void) | undefined;
  readonly newSessionError?: acp.RequestError | undefined;
  readonly loadError?: ((sessionId: string) => acp.RequestError | null) | undefined;
  readonly closeError?: ((sessionId: string) => acp.RequestError | null) | undefined;
  readonly replayOnLoad?: boolean;
  readonly sessions?: readonly acp.SessionInfo[];
  readonly configOptions?: readonly acp.SessionConfigOption[];
  readonly setConfigOptions?:
    | readonly acp.SessionConfigOption[]
    | ((value: string) => readonly acp.SessionConfigOption[])
    | undefined;
  readonly setConfigOptionError?: acp.RequestError | undefined;
  /** `_meta` returned on session/new and session/load answers, when set. */
  readonly sessionMeta?: Record<string, unknown>;
}

interface InProcessAgent {
  readonly handle: ProcessHandle;
  readonly requests: string[];
  readonly notifications: string[];
  readonly newSessionParams: acp.NewSessionRequest[];
  readonly listParams: acp.ListSessionsRequest[];
  readonly setConfigOptionParams: acp.SetSessionConfigOptionRequest[];
  /** Raw params of `session/fork` requests, captured by the wildcard handler. */
  readonly forkParams: Array<Record<string, unknown>>;
  close(): void;
}

function textChunk(text: string, messageId = "msg-unit-1"): acp.SessionUpdate {
  return {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    messageId,
  };
}

function modelOptions(current: string): acp.SessionConfigOption[] {
  return [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: current,
      options: [
        { value: "fake-model-a", name: "Fake Model A" },
        { value: "fake-model-b", name: "Fake Model B" },
      ],
    },
  ];
}

async function sendUpdate(
  ctx: acp.AgentRequestContext<unknown>,
  sessionId: string,
  update: acp.SessionUpdate,
): Promise<void> {
  await ctx.client.notify(acp.methods.client.session.update, { sessionId, update });
}

function createAgent(config: AgentConfig = {}): InProcessAgent {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const requests: string[] = [];
  const notifications: string[] = [];
  const newSessionParams: acp.NewSessionRequest[] = [];
  const listParams: acp.ListSessionsRequest[] = [];
  const setConfigOptionParams: acp.SetSessionConfigOptionRequest[] = [];
  const forkParams: Array<Record<string, unknown>> = [];
  let counter = 0;

  const handle: ProcessHandle = {
    pid: 5252,
    stdin: toAgent,
    stdout: toClient,
    stderr: new PassThrough(),
    exited: new Promise<never>(() => undefined),
    startupTimedOut: false,
    running: true,
    onExit: () => () => undefined,
    onStderrLine: () => () => undefined,
    stderrTail: () => [],
    waitForExit: () => new Promise<never>(() => undefined),
    kill: () => true,
  };

  const app = acp.agent({ name: "unit-agent" });
  app.onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: 1,
    agentCapabilities: config.capabilities ?? {
      loadSession: true,
      sessionCapabilities: { list: {}, close: {} },
    },
    agentInfo: { name: "unit-vibe", version: "0.0.0-test" },
    authMethods: [],
  }));
  app.onRequest(acp.methods.agent.session.new, (ctx) => {
    requests.push("session/new");
    newSessionParams.push(ctx.params);
    if (config.newSessionError !== undefined) {
      throw config.newSessionError;
    }
    counter += 1;
    return {
      sessionId: `sess-unit-${counter}`,
      ...(config.configOptions === undefined
        ? {}
        : { configOptions: [...config.configOptions] }),
      ...(config.sessionMeta === undefined ? {} : { _meta: config.sessionMeta }),
    };
  });
  app.onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
    requests.push("session/set_config_option");
    setConfigOptionParams.push(ctx.params);
    if (config.setConfigOptionError !== undefined) {
      throw config.setConfigOptionError;
    }
    const options =
      typeof config.setConfigOptions === "function"
        ? config.setConfigOptions(String(ctx.params.value))
        : (config.setConfigOptions ?? config.configOptions ?? []);
    return { configOptions: [...options] };
  });
  app.onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    requests.push("session/prompt");
    if (config.onPrompt === undefined) {
      return { stopReason: "end_turn" };
    }
    return config.onPrompt(ctx);
  });
  app.onRequest(acp.methods.agent.session.list, (ctx) => {
    requests.push("session/list");
    listParams.push(ctx.params);
    return { sessions: [...(config.sessions ?? [])] };
  });
  app.onRequest(acp.methods.agent.session.load, async (ctx) => {
    requests.push("session/load");
    const failure = config.loadError?.(ctx.params.sessionId);
    if (failure !== undefined && failure !== null) {
      throw failure;
    }
    if (config.replayOnLoad === true) {
      await sendUpdate(
        ctx,
        ctx.params.sessionId,
        textChunk("Replayed answer.", "hist-2"),
      );
    }
    return config.sessionMeta === undefined ? {} : { _meta: config.sessionMeta };
  });
  app.onRequest(acp.methods.agent.session.close, (ctx) => {
    requests.push("session/close");
    const failure = config.closeError?.(ctx.params.sessionId);
    if (failure !== undefined && failure !== null) {
      throw failure;
    }
    return {};
  });
  app.onNotification(acp.methods.agent.session.cancel, (ctx) => {
    notifications.push("session/cancel");
    config.onCancel?.(ctx.params.sessionId);
  });
  app.onRequest("*", (ctx) => {
    // session/fork is UNSTABLE ACP (absent from this SDK's method map),
    // so the wildcard captures its raw params for wire assertions (N2).
    if (ctx.method === "session/fork") {
      forkParams.push(ctx.params as Record<string, unknown>);
      return { sessionId: "sess-forked-1" };
    }
    throw acp.RequestError.methodNotFound(ctx.method);
  });
  app.onNotification("*", () => undefined);

  const connection = app.connect(
    acp.ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent)),
  );

  return {
    handle,
    requests,
    notifications,
    newSessionParams,
    listParams,
    setConfigOptionParams,
    forkParams,
    close: () => {
      connection.close();
    },
  };
}

interface UnitHarness {
  readonly agent: InProcessAgent;
  readonly client: AcpClient;
  readonly store: StateStore;
  readonly manager: SessionManager;
  readonly project: string;
}

const live: UnitHarness[] = [];

async function startHarness(
  config: AgentConfig = {},
  options: {
    readonly cancelTimeoutMs?: number;
    readonly promptIdleTimeoutMs?: number;
    readonly requestTimeoutMs?: number;
  } = {},
): Promise<UnitHarness> {
  const project = mkdtempSync(join(TMP_ROOT, "session-unit-"));
  const agent = createAgent(config);
  const client = new AcpClient({
    process: agent.handle,
    clientInfo: { name: "session-unit", version: "0.0.0" },
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
  });
  await client.start();
  const store = createStateStore({ projectDir: project });
  const manager = new SessionManager({
    client,
    store,
    ...(options.cancelTimeoutMs === undefined
      ? {}
      : { cancelTimeoutMs: options.cancelTimeoutMs }),
    ...(options.promptIdleTimeoutMs === undefined
      ? {}
      : { promptIdleTimeoutMs: options.promptIdleTimeoutMs }),
  });
  const harness: UnitHarness = { agent, client, store, manager, project };
  live.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of live.splice(0)) {
    try {
      await harness.manager.shutdown();
    } catch {
      // Teardown failures must not mask the test result.
    }
    await harness.client.close();
    harness.agent.close();
    rmSync(harness.project, { recursive: true, force: true });
  }
});

function textSegments(state: ViewState): string[] {
  const segments = [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail?.segments ?? []),
  ];
  return segments
    .filter((segment) => segment.kind === "text")
    .map((segment) => (segment.kind === "text" ? segment.text : ""));
}

function createDeferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolveValue: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveValue = resolve;
  });
  return { promise, resolve: resolveValue };
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met within timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Let queued NDJSON notifications reach the client before asserting. */
async function flushSettledUpdates(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("SessionManager session creation", () => {
  it("sends session/new with an absolute realpath cwd and records the session", async () => {
    const harness = await startHarness();

    // "missing-child/.." is normalized away; the agent must still see the
    // canonical absolute project directory.
    const handle = await harness.manager.newSession(
      join(harness.project, ".", "missing-child", ".."),
    );
    const expected = realpathSync(harness.project);

    expect(handle.cwd).toBe(expected);
    expect(handle.resumed).toBe(false);
    expect(harness.agent.newSessionParams.at(-1)?.cwd).toBe(expected);
    expect(harness.agent.newSessionParams.at(-1)?.mcpServers).toEqual([]);
    expect(harness.store.state.activeSessionId).toBe(handle.sessionId);
    expect(harness.store.state.projectDir).toBe(expected);
    expect(harness.manager.getSessionId()).toBe(handle.sessionId);
  });

  it("refuses a second session while one is active", async () => {
    const harness = await startHarness();
    await harness.manager.newSession(harness.project);

    await expect(harness.manager.newSession(harness.project)).rejects.toBeInstanceOf(
      SessionError,
    );
    expect(harness.agent.requests.filter((r) => r === "session/new")).toHaveLength(1);
  });
});

describe("SessionManager prompt streaming", () => {
  it("applies each session/update exactly once over the wire", async () => {
    const harness = await startHarness({
      onPrompt: async (ctx) => {
        await sendUpdate(ctx, ctx.params.sessionId, {
          sessionUpdate: "notice",
          severity: "info",
          title: "Debug notice",
          description: "desc",
        } as acp.SessionUpdate);
        await sendUpdate(ctx, ctx.params.sessionId, {
          sessionUpdate: "usage_update",
          used: 120_000,
          size: 940_000,
        } as acp.SessionUpdate);
        return { stopReason: "end_turn" };
      },
    });
    await harness.manager.newSession(harness.project);

    let commits = 0;
    const unsubscribe = harness.store.subscribe(() => {
      commits += 1;
    });
    await harness.manager.prompt("hello");
    unsubscribe();

    const state = harness.store.getState();
    const segments = [
      ...state.conversation.finalized.flatMap((entry) => entry.segments),
      ...(state.conversation.tail?.segments ?? []),
    ];
    const titles = segments
      .filter((segment) => segment.kind === "notice")
      .map((segment) => (segment.kind === "notice" ? segment.title : ""))
      .sort();
    expect(titles).toEqual(["Context usage", "Debug notice"]);
    // 2 session/update notifications + 1 finishTurn commit, each once.
    expect(commits).toBe(3);
    expect(state.errors).toEqual([]);
    expect(state.unknownUpdates).toEqual([]);
  });

  it("maps prompt-response usage into result and store and tolerates malformed usage", async () => {
    const valid = await startHarness({
      onPrompt: async () =>
        ({
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        }) as unknown as acp.PromptResponse,
    });
    await valid.manager.newSession(valid.project);
    const result = await valid.manager.prompt("hello");
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });
    expect(valid.store.getState().usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });
    expect(valid.store.getState().errors).toEqual([]);

    const malformed = await startHarness({
      onPrompt: async () =>
        ({
          stopReason: "end_turn",
          usage: { inputTokens: "ten" },
        }) as unknown as acp.PromptResponse,
    });
    await malformed.manager.newSession(malformed.project);
    const malformedResult = await malformed.manager.prompt("hello");
    expect(malformedResult.stopReason).toBe("end_turn");
    expect(malformedResult.usage).toBeUndefined();
    expect(malformed.store.getState().usage).toBeNull();
    expect(malformed.store.getState().errors).toEqual([]);
  });

  it("streams agent updates into the store and drops foreign-session updates", async () => {
    const harness = await startHarness({
      onPrompt: async (ctx) => {
        await sendUpdate(ctx, "sess-foreign", textChunk("Foreign text.", "msg-foreign"));
        await sendUpdate(ctx, ctx.params.sessionId, textChunk("Real ", "msg-real"));
        await sendUpdate(ctx, ctx.params.sessionId, textChunk("text.", "msg-real"));
        return { stopReason: "end_turn" };
      },
    });
    await harness.manager.newSession(harness.project);

    const result = await harness.manager.prompt("hello");

    expect(result.stopReason).toBe("end_turn");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(harness.agent.requests).toContain("session/prompt");
    expect(harness.store.state.lastStopReason).toBe("end_turn");
    expect(harness.store.state.conversation.tail).toBeNull();
    expect(harness.store.state.conversation.finalized.at(-1)?.stopReason).toBe(
      "end_turn",
    );

    const text = textSegments(harness.store.state).join(" ");
    expect(text).toContain("Real text.");
    // The update for another session id must never reach the active store.
    expect(text).not.toContain("Foreign");
  });

  it("rejects a second prompt while one is in flight instead of interleaving", async () => {
    const deferred = createDeferred<acp.PromptResponse>();
    const harness = await startHarness({ onPrompt: () => deferred.promise });
    await harness.manager.newSession(harness.project);

    const first = harness.manager.prompt("one");
    await expect(harness.manager.prompt("two")).rejects.toBeInstanceOf(
      PromptInFlightError,
    );

    deferred.resolve({ stopReason: "end_turn" });
    await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(harness.agent.requests.filter((r) => r === "session/prompt")).toHaveLength(1);
  });
});

describe("SessionManager prompt idle timeout", () => {
  it("completes a streaming prompt that outlives the fixed request timeout", async () => {
    const harness = await startHarness(
      {
        onPrompt: async (ctx) => {
          for (let index = 0; index < 6; index += 1) {
            await sendUpdate(
              ctx,
              ctx.params.sessionId,
              textChunk(`streamed ${index} `, "msg-idle-stream"),
            );
            await new Promise((resolve) => setTimeout(resolve, 90));
          }
          return { stopReason: "end_turn" };
        },
      },
      { requestTimeoutMs: 250, promptIdleTimeoutMs: 5_000 },
    );
    await harness.manager.newSession(harness.project);

    const result = await harness.manager.prompt("long turn");

    expect(result.stopReason).toBe("end_turn");
    expect(result.durationMs).toBeGreaterThan(250);
    expect(textSegments(harness.store.state).join(" ")).toContain("streamed 5");
  });

  it("cancels agent-side on inactivity, drops the late response and updates, then accepts a new prompt", async () => {
    let cancelled = false;
    let lateSent = false;
    let turn = 0;
    const harness = await startHarness(
      {
        onPrompt: async (ctx) => {
          turn += 1;
          if (turn === 1) {
            await sendUpdate(
              ctx,
              ctx.params.sessionId,
              textChunk("before silence ", "msg-stall"),
            );
            while (!cancelled) {
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await sendUpdate(
              ctx,
              ctx.params.sessionId,
              textChunk("LATE-AFTER-TIMEOUT ", "msg-stall"),
            );
            lateSent = true;
            // Late response after the client already timed out and cancelled.
            return { stopReason: "end_turn" };
          }
          await sendUpdate(
            ctx,
            ctx.params.sessionId,
            textChunk("second turn ok", "msg-second"),
          );
          return { stopReason: "end_turn" };
        },
        onCancel: () => {
          cancelled = true;
        },
      },
      { promptIdleTimeoutMs: 300 },
    );
    await harness.manager.newSession(harness.project);
    let hookFired = false;
    harness.manager.onCancel(() => {
      hookFired = true;
    });

    let failure: unknown = null;
    try {
      await harness.manager.prompt("stall please");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(PromptIdleTimeoutError);
    expect((failure as Error).message).toContain("inactivity");
    // The timeout must reach the agent as session/cancel, not just reject.
    await waitFor(() => harness.agent.notifications.includes("session/cancel"), 2_000);
    expect(hookFired).toBe(true);

    await waitFor(() => lateSent, 2_000);
    await flushSettledUpdates();
    const textAfterTimeout = textSegments(harness.store.state).join(" ");
    expect(textAfterTimeout).toContain("before silence");
    expect(textAfterTimeout).not.toContain("LATE-AFTER-TIMEOUT");

    const second = await harness.manager.prompt("again");
    expect(second.stopReason).toBe("end_turn");
    expect(textSegments(harness.store.state).join(" ")).toContain("second turn ok");
  });
});

describe("SessionManager setModel", () => {
  it("applies an advertised model, sends the exact request and updates the handle", async () => {
    const harness = await startHarness({
      configOptions: modelOptions("fake-model-a"),
      setConfigOptions: (value) => modelOptions(value),
    });
    const handle = await harness.manager.newSession(harness.project);
    const advertised = handle.configOptions?.find((option) => option.id === "model");
    expect(advertised?.options?.map((choice) => choice.value)).toEqual([
      "fake-model-a",
      "fake-model-b",
    ]);

    const confirmed = await harness.manager.setModel("fake-model-b");
    expect(confirmed.value).toBe("fake-model-b");
    expect(harness.agent.setConfigOptionParams).toHaveLength(1);
    expect(harness.agent.setConfigOptionParams[0]).toMatchObject({
      sessionId: handle.sessionId,
      configId: "model",
      value: "fake-model-b",
    });
    expect(
      harness.manager.active?.configOptions?.find((option) => option.id === "model")?.value,
    ).toBe("fake-model-b");
  });

  it("flattens grouped advertised choices onto the handle", async () => {
    const grouped: acp.SessionConfigOption[] = [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "fake-model-a",
        options: [
          {
            group: "fake-group",
            name: "Fake group",
            options: [{ value: "fake-model-a", name: "Fake Model A" }],
          },
        ],
      },
    ];
    const harness = await startHarness({ configOptions: grouped });
    const handle = await harness.manager.newSession(harness.project);
    expect(
      handle.configOptions
        ?.find((option) => option.id === "model")
        ?.options?.map((choice) => choice.value),
    ).toEqual(["fake-model-a"]);
  });

  it("rejects an unadvertised model before sending anything", async () => {
    const harness = await startHarness({
      configOptions: modelOptions("fake-model-a"),
      setConfigOptions: (value) => modelOptions(value),
    });
    await harness.manager.newSession(harness.project);
    await expect(harness.manager.setModel("nope")).rejects.toThrow(
      /unknown model 'nope'.*fake-model-a/,
    );
    expect(harness.agent.requests).not.toContain("session/set_config_option");
  });

  it("rejects when the agent advertises no model option", async () => {
    const harness = await startHarness({});
    await harness.manager.newSession(harness.project);
    await expect(harness.manager.setModel("fake-model-b")).rejects.toThrow(
      /does not advertise a selectable 'model'/,
    );
    expect(harness.agent.requests).not.toContain("session/set_config_option");
  });

  it("rejects when the agent response does not confirm the selection", async () => {
    const harness = await startHarness({ configOptions: modelOptions("fake-model-a") });
    await harness.manager.newSession(harness.project);
    await expect(harness.manager.setModel("fake-model-b")).rejects.toThrow(
      /did not confirm model selection 'fake-model-b'.*no model option|did not confirm model selection 'fake-model-b'.*'fake-model-a'/,
    );
  });

  it("re-issues a stale model confirmation once and accepts the catch-up (F9)", async () => {
    let calls = 0;
    const harness = await startHarness({
      configOptions: modelOptions("fake-model-a"),
      setConfigOptions: (value) => {
        calls += 1;
        // First response lags one write (previous model), second confirms.
        return modelOptions(calls === 1 ? "fake-model-a" : value);
      },
    });
    await harness.manager.newSession(harness.project);
    const confirmed = await harness.manager.setModel("fake-model-b");
    expect(confirmed.value).toBe("fake-model-b");
    expect(calls).toBe(2);
  });

  it("still fails closed when the model never confirms after the re-issue (F9)", async () => {
    let calls = 0;
    const harness = await startHarness({
      configOptions: modelOptions("fake-model-a"),
      setConfigOptions: () => {
        calls += 1;
        return modelOptions("fake-model-a");
      },
    });
    await harness.manager.newSession(harness.project);
    await expect(harness.manager.setModel("fake-model-b")).rejects.toThrow(
      /did not confirm model selection 'fake-model-b'.*'fake-model-a'/,
    );
    expect(calls).toBe(2);
  });

  it("accepts a stale thought_level snapshot on write acknowledgement (F11)", async () => {
    let calls = 0;
    const thinkingOption = (currentValue: string) => ({
      id: "thinking",
      name: "Thinking",
      type: "select" as const,
      category: "thought_level",
      currentValue,
      options: [
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    });
    const harness = await startHarness({
      configOptions: [...modelOptions("fake-model-a"), thinkingOption("high")],
      // The write persists, but the snapshot never moves (catalog default).
      setConfigOptions: () => {
        calls += 1;
        return [thinkingOption("high")];
      },
    });
    await harness.manager.newSession(harness.project);
    const confirmed = await harness.manager.setConfigOption("thinking", "max");
    expect(confirmed.value).toBe("high");
    expect(calls).toBe(1);
  });

  it("still rejects a thought_level write missing from the response (F11)", async () => {
    const harness = await startHarness({
      configOptions: [
        ...modelOptions("fake-model-a"),
        {
          id: "thinking",
          name: "Thinking",
          type: "select" as const,
          category: "thought_level",
          currentValue: "high",
          options: [{ value: "max", name: "Max" }],
        },
      ],
      setConfigOptions: () => [],
    });
    await harness.manager.newSession(harness.project);
    await expect(harness.manager.setConfigOption("thinking", "max")).rejects.toThrow(
      /did not confirm thinking selection 'max'.*no thinking option/,
    );
  });

  it("does not re-issue non-model options on a confirmation mismatch (F9)", async () => {
    let calls = 0;
    const harness = await startHarness({
      configOptions: [
        ...modelOptions("fake-model-a"),
        {
          id: "thinking",
          name: "Thinking",
          type: "select" as const,
          currentValue: "high",
          options: [
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
          ],
        },
      ],
      setConfigOptions: () => {
        calls += 1;
        return [
          {
            id: "thinking",
            name: "Thinking",
            type: "select" as const,
            currentValue: "high",
            options: [
              { value: "high", name: "High" },
              { value: "max", name: "Max" },
            ],
          },
        ];
      },
    });
    await harness.manager.newSession(harness.project);
    await expect(harness.manager.setConfigOption("thinking", "max")).rejects.toThrow(
      /did not confirm thinking selection 'max'.*'high'/,
    );
    expect(calls).toBe(1);
  });

  it("maps an agent rejection of set_config_option to ConfigOptionRejectedError without raw text", async () => {
    const configOptions: acp.SessionConfigOption[] = [
      ...modelOptions("fake-model-a"),
      {
        id: "thinking",
        name: "Thinking",
        type: "select",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const harness = await startHarness({
      configOptions,
      setConfigOptionError: new acp.RequestError(
        -32602,
        "Unknown thinking value from the pinned configuration",
      ),
    });
    await harness.manager.newSession(harness.project);
    const rejection = await harness.manager
      .setConfigOption("thinking", "high")
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(ConfigOptionRejectedError);
    const typed = rejection as ConfigOptionRejectedError;
    expect(typed.configId).toBe("thinking");
    expect(typed.value).toBe("high");
    expect(typed.message).not.toContain("pinned configuration");
    expect(harness.agent.requests).not.toContain("session/prompt");
  });

  it("keeps auth, protocol and transport failures distinct from ConfigOptionRejectedError", async () => {
    const configOptions: acp.SessionConfigOption[] = [
      ...modelOptions("fake-model-a"),
      {
        id: "thinking",
        name: "Thinking",
        type: "select",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const protocolHarness = await startHarness({
      configOptions,
      setConfigOptionError: new acp.RequestError(-32603, "internal failure"),
    });
    await protocolHarness.manager.newSession(protocolHarness.project);
    const protocolError = await protocolHarness.manager
      .setConfigOption("thinking", "high")
      .catch((error: unknown) => error);
    expect(protocolError).not.toBeInstanceOf(ConfigOptionRejectedError);
    expect(protocolError).toMatchObject({ code: "protocol" });

    const authHarness = await startHarness({
      configOptions,
      setConfigOptionError: new acp.RequestError(-32000, "Missing API key"),
    });
    await authHarness.manager.newSession(authHarness.project);
    const authError = await authHarness.manager
      .setConfigOption("thinking", "high")
      .catch((error: unknown) => error);
    expect(authError).not.toBeInstanceOf(ConfigOptionRejectedError);
    expect(authError).toBeInstanceOf(AuthError);

    const transportHarness = await startHarness({ configOptions });
    await transportHarness.manager.newSession(transportHarness.project);
    await transportHarness.client.close();
    const transportError = await transportHarness.manager
      .setConfigOption("thinking", "high")
      .catch((error: unknown) => error);
    expect(transportError).not.toBeInstanceOf(ConfigOptionRejectedError);
    expect(transportError).toBeInstanceOf(ConnectionClosedError);
  });

  it("keeps local choice validation distinct from an agent rejection", async () => {
    const configOptions: acp.SessionConfigOption[] = [
      ...modelOptions("fake-model-a"),
      {
        id: "thinking",
        name: "Thinking",
        type: "select",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ];
    const harness = await startHarness({ configOptions });
    await harness.manager.newSession(harness.project);
    const rejection = await harness.manager
      .setConfigOption("thinking", "max")
      .catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(SessionError);
    expect(rejection).not.toBeInstanceOf(ConfigOptionRejectedError);
    expect(harness.agent.requests).not.toContain("session/set_config_option");
    expect(harness.agent.requests).not.toContain("session/prompt");
  });

  it("rejects invalid aliases and calls without a session without any wire request", async () => {
    const harness = await startHarness({
      configOptions: modelOptions("fake-model-a"),
      setConfigOptions: (value) => modelOptions(value),
    });
    await expect(harness.manager.setModel("fake-model-b")).rejects.toThrow(
      /no session is active/,
    );
    await harness.manager.newSession(harness.project);
    await expect(harness.manager.setModel("")).rejects.toBeInstanceOf(SessionError);
    await expect(harness.manager.setModel("bad\nalias")).rejects.toBeInstanceOf(SessionError);
    await expect(harness.manager.setModel("x".repeat(201))).rejects.toBeInstanceOf(SessionError);
    expect(harness.agent.requests).not.toContain("session/set_config_option");
  });

  it("rejects while a prompt is in flight and leaves the turn untouched", async () => {
    const deferred = createDeferred<acp.PromptResponse>();
    const harness = await startHarness({
      configOptions: modelOptions("fake-model-a"),
      setConfigOptions: (value) => modelOptions(value),
      onPrompt: () => deferred.promise,
    });
    await harness.manager.newSession(harness.project);
    const first = harness.manager.prompt("one");
    await expect(harness.manager.setModel("fake-model-b")).rejects.toBeInstanceOf(
      PromptInFlightError,
    );
    deferred.resolve({ stopReason: "end_turn" });
    await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
    expect(harness.agent.requests).not.toContain("session/set_config_option");
  });
});

describe("SessionManager cancel", () => {
  it("cancels a hung prompt locally, runs the permission hook, and stores cancelled", async () => {
    const cancelHook = vi.fn();
    const harness = await startHarness(
      { onPrompt: () => new Promise<acp.PromptResponse>(() => undefined) },
      { cancelTimeoutMs: 40 },
    );
    await harness.manager.newSession(harness.project);
    const unsubscribe = harness.manager.onCancel(cancelHook);

    const pending = harness.manager.prompt("long turn");
    await waitFor(() => harness.agent.requests.includes("session/prompt"), 1_000);
    harness.manager.cancel();

    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
    expect(cancelHook).toHaveBeenCalledTimes(1);
    expect(harness.agent.notifications).toContain("session/cancel");
    expect(harness.store.state.lastStopReason).toBe("cancelled");
    expect(harness.store.state.conversation.finalized.at(-1)?.role).toBe("system");
    unsubscribe();
  });

  it("settles idle when the agent flushes a trailing update after cancel", async () => {
    // Reproduces the archived live phase-3 record step 5: vibe keeps sending
    // session/update after session/cancel. Those updates must not reopen a tail
    // that nothing finalizes.
    let releasePrompt: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const lateFlushed = createDeferred<void>();
    const harness = await startHarness({
      onPrompt: async (ctx) => {
        await sendUpdate(ctx, ctx.params.sessionId, textChunk("Partial answer.", "msg-1"));
        await released;
        await sendUpdate(
          ctx,
          ctx.params.sessionId,
          textChunk("Late trailing text.", "msg-2"),
        );
        lateFlushed.resolve();
        return { stopReason: "cancelled" };
      },
      onCancel: () => releasePrompt(),
    });
    await harness.manager.newSession(harness.project);

    const pending = harness.manager.prompt("run something long");
    await waitFor(
      () => textSegments(harness.store.state).includes("Partial answer."),
      1_000,
    );
    harness.manager.cancel();
    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
    await lateFlushed.promise;
    await flushSettledUpdates();

    const state = harness.store.state;
    expect(state.conversation.tail).toBeNull();
    expect(state.lastStopReason).toBe("cancelled");
    expect(state.conversation.finalized.at(-1)?.role).toBe("system");
    expect(textSegments(state).join(" ")).not.toContain("Late trailing text.");
  });

  it("never double-finishes when the cancelled response settles late", async () => {
    const deferred = createDeferred<acp.PromptResponse>();
    const harness = await startHarness(
      { onPrompt: () => deferred.promise },
      { cancelTimeoutMs: 40 },
    );
    await harness.manager.newSession(harness.project);

    const pending = harness.manager.prompt("long turn");
    await waitFor(() => harness.agent.requests.includes("session/prompt"), 1_000);
    harness.manager.cancel();
    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });

    const afterCancel = harness.store.state;
    const stopRows = afterCancel.conversation.finalized.filter(
      (entry) => entry.role === "system",
    ).length;
    expect(stopRows).toBe(1);

    deferred.resolve({ stopReason: "cancelled" });
    await flushSettledUpdates();

    const state = harness.store.state;
    expect(state.conversation.finalized).toHaveLength(
      afterCancel.conversation.finalized.length,
    );
    expect(
      state.conversation.finalized.filter((entry) => entry.role === "system"),
    ).toHaveLength(1);
    expect(state.conversation.tail).toBeNull();
  });
});

describe("SessionManager capability gating", () => {
  it("throws CapabilityError for load/list/close when the agent advertises none", async () => {
    const harness = await startHarness({
      capabilities: { loadSession: false },
    });
    const handle = await harness.manager.newSession(harness.project);

    await expect(harness.manager.list()).rejects.toBeInstanceOf(CapabilityError);
    await expect(harness.manager.list()).rejects.toThrow(
      "agent does not advertise session/list",
    );
    await expect(harness.manager.load(handle.sessionId)).rejects.toBeInstanceOf(
      CapabilityError,
    );
    await expect(harness.manager.close()).rejects.toBeInstanceOf(CapabilityError);

    // A gated call must fail before any wire traffic.
    expect(harness.agent.requests).not.toContain("session/list");
    expect(harness.agent.requests).not.toContain("session/load");
    expect(harness.agent.requests).not.toContain("session/close");
  });

  it("lists sessions with an absolute cwd filter and maps summaries", async () => {
    const harness = await startHarness({
      sessions: [
        {
          sessionId: "sess-a",
          cwd: "/tmp/opencode/example",
          title: "Example",
          updatedAt: "2026-11-23T00:00:00.000Z",
        },
      ],
    });

    const page = await harness.manager.list({ cwd: harness.project });

    expect(page.nextCursor).toBeNull();
    expect(page.sessions).toEqual([
      {
        sessionId: "sess-a",
        cwd: "/tmp/opencode/example",
        title: "Example",
        updatedAt: Date.parse("2026-11-23T00:00:00.000Z"),
      },
    ]);
    expect(harness.manager.sessions).toEqual(page.sessions);
    expect(harness.agent.listParams.at(-1)?.cwd).toBe(realpathSync(harness.project));
  });
});

describe("SessionManager fork (N2 wire shape)", () => {
  it("sends messageId both top-level and in _meta, and adopts the fork", async () => {
    const harness = await startHarness({
      // `fork` is unstable ACP: absent from this SDK's typings, read by
      // the client through a structural cast (src/acp/client.ts).
      capabilities: {
        loadSession: true,
        sessionCapabilities: { list: {}, close: {}, fork: {} },
      } as unknown as acp.AgentCapabilities,
    });
    const handle = await harness.manager.newSession(harness.project);

    const forked = await harness.manager.fork(handle.sessionId, "journal-3");

    expect(forked.sessionId).toBe("sess-forked-1");
    expect(harness.agent.forkParams).toHaveLength(1);
    const params = harness.agent.forkParams[0] ?? {};
    expect(params["sessionId"]).toBe(handle.sessionId);
    expect(params["messageId"]).toBe("journal-3");
    expect(params["_meta"]).toEqual({ messageId: "journal-3" });
    expect(params["cwd"]).toBe(realpathSync(harness.project));
  });

  it("refuses fork before any wire traffic when the agent advertises none", async () => {
    const harness = await startHarness();
    const handle = await harness.manager.newSession(harness.project);

    await expect(harness.manager.fork(handle.sessionId, "journal-3")).rejects.toBeInstanceOf(
      CapabilityError,
    );
    expect(harness.agent.forkParams).toHaveLength(0);
  });
});

describe("SessionManager load and close", () => {
  it("loads a known session id, replays updates into the store and resumes", async () => {
    const harness = await startHarness({ replayOnLoad: true });
    await harness.manager.newSession(harness.project);

    const handle = await harness.manager.load("sess-known");

    expect(handle.sessionId).toBe("sess-known");
    expect(handle.resumed).toBe(true);
    expect(harness.store.state.activeSessionId).toBe("sess-known");
    expect(textSegments(harness.store.state).join(" ")).toContain("Replayed answer.");
  });

  it("surfaces an unknown session id as SessionError and keeps the active session", async () => {
    const harness = await startHarness({
      loadError: (sessionId) =>
        sessionId === "missing"
          ? new acp.RequestError(-32602, `Session not found: ${sessionId}`)
          : null,
    });
    const created = await harness.manager.newSession(harness.project);

    const error: unknown = await harness.manager.load("missing").catch((err) => err);

    expect(error).toBeInstanceOf(SessionError);
    expect((error as Error).message).toMatch(/Session not found: missing/);
    expect(harness.manager.getSessionId()).toBe(created.sessionId);
    expect(harness.store.state.activeSessionId).toBe(created.sessionId);
  });

  it("closes the session, resets the store and is idempotent", async () => {
    const harness = await startHarness();
    await harness.manager.newSession(harness.project);

    await harness.manager.close();
    await harness.manager.close();

    expect(harness.agent.requests.filter((r) => r === "session/close")).toHaveLength(1);
    expect(harness.store.state.activeSessionId).toBeNull();
    expect(harness.manager.active).toBeNull();
  });

  it("treats -32602 on close as idempotent success but still rejects load", async () => {
    // Regression for audit D1: vibe-acp 3.1.2 raises SessionNotFoundError
    // (-32602) for a session it forgot, so close() must not surface it.
    const harness = await startHarness({
      closeError: (sessionId) =>
        new acp.RequestError(-32602, `Session not found: ${sessionId}`),
      loadError: () => new acp.RequestError(-32602, "Session not found: missing"),
    });
    await harness.manager.newSession(harness.project);

    await expect(harness.manager.close()).resolves.toBeUndefined();

    expect(harness.agent.requests).toContain("session/close");
    expect(harness.manager.active).toBeNull();
    expect(harness.store.state.activeSessionId).toBeNull();
    // The same code must remain a failure for load: -32602 is only tolerated
    // as "already closed", never as "successfully loaded".
    await expect(harness.manager.load("missing")).rejects.toBeInstanceOf(SessionError);
  });

  it("cancels a running turn, closes the session and disconnects on shutdown", async () => {
    const harness = await startHarness({
      onPrompt: () => new Promise<acp.PromptResponse>(() => undefined),
    });
    await harness.manager.newSession(harness.project);
    const pending = harness.manager.prompt("in flight");

    await harness.manager.shutdown();

    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
    expect(harness.agent.requests).toContain("session/close");
    expect(harness.client.status).toBe("closed");
    expect(harness.store.state.activeSessionId).toBeNull();
  });
});

describe("SessionManager error mapping and session guard", () => {
  it("maps -32000 to AuthError with the official Vibe setup instruction", async () => {
    const harness = await startHarness({
      newSessionError: new acp.RequestError(
        -32000,
        "Missing API key for unit provider.",
      ),
    });

    const error: unknown = await harness.manager
      .newSession(harness.project)
      .catch((err) => err);

    expect(error).toBeInstanceOf(AuthError);
    expect(error).toBeInstanceOf(AuthRequiredError);
    const message = (error as Error).message;
    expect(message).toMatch(/Missing API key for unit provider/);
    expect(message).toMatch(/vibe --setup/);
    expect(message).toMatch(/docs\.mistral\.ai\/vibe\/code\/cli\/install-setup/);
    expect(message).toMatch(/never reads/);
    expect(harness.agent.requests).not.toContain("authenticate");
    expect(() => harness.manager.getSessionId()).toThrow(SessionError);
  });

  it("guards every request against a missing or mismatched session id", async () => {
    const harness = await startHarness();

    await expect(harness.manager.prompt("x")).rejects.toBeInstanceOf(SessionError);
    expect(() => harness.manager.cancel()).toThrow(SessionError);

    const handle = await harness.manager.newSession(harness.project);

    await expect(
      harness.manager.prompt("x", { sessionId: "sess-other" }),
    ).rejects.toBeInstanceOf(SessionError);
    expect(() => harness.manager.cancel("sess-other")).toThrow(SessionError);
    await expect(harness.manager.close("sess-other")).rejects.toBeInstanceOf(
      SessionError,
    );

    expect(harness.manager.getSessionId()).toBe(handle.sessionId);
    expect(harness.agent.requests).not.toContain("session/prompt");
    expect(harness.agent.requests).not.toContain("session/close");
  });

  it("keeps config option categories and validated workspace trust", async () => {
    const options: acp.SessionConfigOption[] = [
      {
        id: "model",
        name: "Model",
        type: "select" as const,
        currentValue: "fake-model-a",
        options: [
          {
            value: "fake-model-a",
            name: "Fake Model A",
            _meta: { thinking_levels: ["low", "high", 3, ""] },
          } as { value: string; name: string; _meta: Record<string, unknown> },
          { value: "fake-model-b", name: "Fake Model B" },
        ],
      },
      {
        id: "effort",
        name: "Thinking",
        type: "select" as const,
        currentValue: "high",
        category: "thought_level",
        options: [{ value: "high", name: "High" }],
      },
    ];
    const harness = await startHarness({
      configOptions: options,
      sessionMeta: { workspace_trust: { status: "trusted" } },
    });
    const handle = await harness.manager.newSession(harness.project);
    expect(handle.workspaceTrust).toBe("trusted");
    expect(
      handle.configOptions?.find((option) => option.category === "thought_level")?.id,
    ).toBe("effort");
    const firstModel = handle.configOptions?.find((option) => option.id === "model");
    expect(firstModel?.options?.[0]?.thinkingLevels).toEqual(["low", "high"]);
  });

  it("drops unusable workspace-trust words instead of guessing", async () => {
    const harness = await startHarness({
      sessionMeta: { workspace_trust: { status: "probably-fine" } },
    });
    const handle = await harness.manager.newSession(harness.project);
    expect(handle.workspaceTrust).toBeUndefined();
  });
});
