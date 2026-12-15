/**
 * End-to-end integration suite (plan task T18, wave 10; revision-2 client-crash
 * orphan case).
 *
 * Every test drives the real facade (`createVibeAgent`, the composition the
 * removed TUI used to wrap) or the real `--check` flow against
 * `tests/fake-agent/fake-agent.mjs`, spawned through the real ProcessManager.
 * That exercises process spawning, the NDJSON transport,
 * reverse requests, the state reducer, permissions, terminal cleanup and the
 * shutdown ladder end to end with no network and no Mistral quota.
 *
 * The fake agent's JSONL request/behaviour logs are the assertions' source of
 * truth; tests that can read the store directly assert the rendered view model.
 * Each test owns a fresh project directory under the OS temp directory and asserts a
 * clean teardown (no live managed process, no orphaned agent or terminal).
 *
 * Note on the user turn: ViewState has no local user echo segment (the TUI owns
 * the input row and the agent only sends `user_message_chunk` on replay), so the
 * submitted prompt is proven through the agent's `session/prompt` request log and
 * the resulting conversation, not through a local user segment.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createVibeAgent, type VibeAgent } from "../../src/vibe/index.js";
import { runCheck } from "../../src/cli/check.js";
import { defaultAppConfig } from "../../src/core/config.js";
import {
  AuthRequiredError,
  isAppError,
} from "../../src/core/errors.js";
import type {
  DiffSegment,
  TextSegment,
  ToolCallSegment,
  ViewState,
} from "../../src/core/state.js";
import { NULL_LOGGER } from "../../src/logging/index.js";
import { ProcessManager } from "../../src/process/index.js";

const TMP_ROOT = tmpdir();
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");
const HELPERS_DIR = join(process.cwd(), "tests", "integration", "helpers");
const TIMEOUT_MS = 10_000;
/**
 * The client-crash runner loads the TypeScript sources through helpers/
 * ts-loader.mjs (no dist/ build is assumed), which costs several seconds on a
 * cold Node process, plus handshake and session creation.
 */
const RUNNER_START_TIMEOUT_MS = 30_000;
/** Crash assertions finish well inside this; the startup budget is the long pole. */
const CRASH_TEST_TIMEOUT_MS = 60_000;

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

/** Test-facing runtime adapter over the facade (ex-composition-root shape). */
interface ScenarioRuntime {
  readonly projectDir: string;
  readonly executablePath: string;
  readonly pid: number;
  readonly processManager: ProcessManager;
  readonly store: VibeAgent["store"];
  readonly session: VibeAgent["session"];
  readonly client: VibeAgent["client"];
  readonly permissions: VibeAgent["permissions"];
  readonly done: Promise<void>;
  submit(text: string): Promise<{ stopReason: string } | null>;
  cancel(): void;
  quit(): void;
}

interface ScenarioComposedApp {
  start(): Promise<ScenarioRuntime>;
  stop(reason?: string): Promise<void>;
}

interface ScenarioEnv {
  readonly project: string;
  readonly eventsPath: string;
  readonly logPath: string;
  manager: ProcessManager;
  readonly app: ScenarioComposedApp;
}

interface ScenarioApp extends ScenarioEnv {
  readonly runtime: ScenarioRuntime;
}

interface ScenarioOptions {
  readonly prepare?: (project: string) => void;
  readonly spawnEnv?: Readonly<Record<string, string | undefined>>;
}

const scenarios: ScenarioEnv[] = [];

function createScenario(scenario: string, options: ScenarioOptions = {}): ScenarioEnv {
  const project = mkdtempSync(join(TMP_ROOT, "e2e-"));
  options.prepare?.(project);
  // The fs scenarios read <cwd>/hello.txt; harmless for the others.
  writeFileSync(join(project, "hello.txt"), "hello from the e2e project\n");

  const eventsPath = join(project, ".fake-events.jsonl");
  const logPath = join(project, ".fake-requests.jsonl");
  const manager = new ProcessManager({
    logger: NULL_LOGGER,
    startupTimeoutMs: TIMEOUT_MS,
  });
  let env: ScenarioEnv;
  let agent: VibeAgent | null = null;
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const app: ScenarioComposedApp = {
    async start(): Promise<ScenarioRuntime> {
      agent = await createVibeAgent({
        projectDir: project,
        executablePath: process.execPath,
        args: [FAKE_AGENT, "--scenario", scenario],
        env: {
          FAKE_AGENT_EVENTS: eventsPath,
          FAKE_AGENT_LOG: logPath,
          FAKE_AGENT_LOG_RESET: "1",
          ...(options.spawnEnv ?? {}),
        },
        logger: NULL_LOGGER,
        clientInfo: { name: "opencode-acp-client", version: "0.0.0-e2e" },
        config: {
          startupTimeoutMs: TIMEOUT_MS,
          requestTimeoutMs: TIMEOUT_MS,
          promptIdleTimeoutMs: TIMEOUT_MS,
          permissionPolicy: defaultAppConfig().permissionPolicy,
        },
        onDisconnect: () => resolveDone(),
      });
      env.manager = agent.processManager;
      await agent.createSession();
      const started = agent;
      return {
        projectDir: project,
        executablePath: started.executablePath,
        pid: started.pid,
        processManager: started.processManager,
        store: started.store,
        session: started.session,
        client: started.client,
        permissions: started.permissions,
        done,
        submit: async (text: string) => {
          try {
            return await started.runTask(text);
          } catch {
            return null;
          }
        },
        cancel: () => started.cancel(),
        quit: () => {
          resolveDone();
          void started.dispose().catch(() => undefined);
        },
      };
    },
    async stop(): Promise<void> {
      resolveDone();
      await agent?.dispose().catch(() => undefined);
    },
  };

  env = { project, eventsPath, logPath, manager, app };
  scenarios.push(env);
  return env;
}

async function startScenario(
  scenario: string,
  options: ScenarioOptions = {},
): Promise<ScenarioApp> {
  const env = createScenario(scenario, options);
  const runtime = await env.app.start();
  return { ...env, runtime };
}

afterEach(async () => {
  for (const env of scenarios.splice(0)) {
    try {
      await env.app.stop("test-afterEach");
    } catch {
      // Teardown assertions live in the tests; cleanup must still continue.
    }
    env.manager.killAllSync();
    rmSync(env.project, { recursive: true, force: true });
  }
});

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

function eventsOf(env: ScenarioEnv): FakeEvent[] {
  return readJsonl<FakeEvent>(env.eventsPath);
}

function requestMethods(env: ScenarioEnv): string[] {
  return readJsonl<{ method: string }>(env.logPath).map((entry) => entry.method);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${description}`);
    }
    await sleep(20);
  }
}

function textSegmentsOf(state: ViewState): TextSegment[] {
  const result: TextSegment[] = [];
  for (const segment of state.conversation.finalized.flatMap((entry) => entry.segments)) {
    if (segment.kind === "text") result.push(segment);
  }
  const tail = state.conversation.tail;
  if (tail !== null) {
    for (const segment of tail.segments) {
      if (segment.kind === "text") result.push(segment);
    }
  }
  return result;
}

function textOf(state: ViewState): string {
  return textSegmentsOf(state)
    .map((segment) => segment.text)
    .join("");
}

function findToolCall(state: ViewState): ToolCallSegment | null {
  const segments = [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail === null ? [] : state.conversation.tail.segments),
  ];
  for (const segment of segments) {
    if (segment.kind === "toolcall") return segment;
  }
  return null;
}

function findDiff(state: ViewState): DiffSegment | null {
  const segments = [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail === null ? [] : state.conversation.tail.segments),
  ];
  for (const segment of segments) {
    if (segment.kind === "diff") return segment;
  }
  return null;
}

/** Asserts the shutdown ladder left no managed process and no live agent. */
async function stopAndAssertClean(app: ScenarioApp, agentPid: number): Promise<void> {
  await app.app.stop("e2e-teardown");
  expect(app.manager.liveCount).toBe(0);
  expect(app.runtime.client.status).toBe("closed");
  expect(app.runtime.store.getState().connection.status).toBe("closed");
  expect(isAlive(agentPid)).toBe(false);
}

/**
 * Linux-only orphan check for terminal children: finds live `sleep 30`
 * processes whose cwd is the test project (the terminal scenario's kill target).
 * Uses /proc so no extra dependency is needed; other platforms skip it because
 * the terminal scenario's `terminal_killed` event and count==0 already assert it.
 */
function sleeperPids(project: string): number[] {
  if (process.platform !== "linux") return [];
  const target = realpathSync(project);
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .split("\0")
        .filter((part) => part !== "");
      if (command.length !== 2 || command[0] !== "sleep" || command[1] !== "30") continue;
      if (realpathSync(`/proc/${pid}/cwd`) === target) pids.push(pid);
    } catch {
      // The process exited or is not inspectable: not a leftover of ours.
    }
  }
  return pids;
}

interface CrashRunner {
  readonly project: string;
  readonly pidFile: string;
  readonly runner: ChildProcess;
  stderrText(): string;
  stop(): void;
}

let crashRunner: CrashRunner | null = null;

/**
 * Launches the client-crash harness in its own OS process. It is started from
 * beforeAll so the several seconds the child spends loading the TypeScript
 * sources overlap the other scenarios; the crash test then only awaits the pid
 * file and kills the process.
 */
function launchCrashRunner(): CrashRunner {
  const project = mkdtempSync(join(TMP_ROOT, "e2e-crash-client-"));
  const pidFile = join(project, "pids.json");
  let stderr = "";
  const runner = spawn(
    process.execPath,
    [
      "--experimental-loader",
      join(HELPERS_DIR, "ts-loader.mjs"),
      join(HELPERS_DIR, "client-runner.mjs"),
      project,
      "cancel",
      pidFile,
      FAKE_AGENT,
    ],
    { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe"] },
  );
  runner.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  return {
    project,
    pidFile,
    runner,
    stderrText: () => stderr,
    stop: () => {
      const pids = [runner.pid, readRunnerAgentPid(pidFile)];
      for (const pid of pids) {
        if (typeof pid !== "number" || !isAlive(pid)) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(project, { recursive: true, force: true });
    },
  };
}

function readRunnerAgentPid(pidFile: string): number | null {
  try {
    const parsed = JSON.parse(readFileSync(pidFile, "utf8")) as RunnerPidFile;
    return typeof parsed.agentPid === "number" ? parsed.agentPid : null;
  } catch {
    return null;
  }
}

beforeAll(() => {
  crashRunner = launchCrashRunner();
});

afterAll(() => {
  crashRunner?.stop();
  crashRunner = null;
});

describe("end-to-end flows through the facade", () => {
  it("streams a full turn into the store, logs the session calls and stops cleanly", async () => {
    const app = await startScenario("stream");
    const agentPid = app.runtime.pid;

    expect(agentPid).toBeGreaterThan(0);
    expect(app.runtime.client.protocolVersion).toBe(1);
    expect(app.runtime.session.active?.cwd).toBe(realpathSync(app.project));

    const result = await app.runtime.submit("hello");
    expect(result?.stopReason).toBe("end_turn");

    const state = app.runtime.store.getState();
    expect(state.lastStopReason).toBe("end_turn");
    expect(state.conversation.tail).toBeNull();
    expect(textOf(state)).toContain("Hello from the fake agent.");
    expect(textOf(state)).toContain("Done.");

    const toolCall = findToolCall(state);
    expect(toolCall).not.toBeNull();
    if (toolCall === null) throw new Error("expected a tool call segment");
    expect(toolCall.toolCallId).toBe("tc-stream-1");
    expect(toolCall.toolKind).toBe("edit");
    expect(toolCall.status).toBe("completed");

    const diff = findDiff(state);
    expect(diff).not.toBeNull();
    if (diff === null) throw new Error("expected a diff segment");
    expect(diff.path.length).toBeGreaterThan(0);
    expect(diff.newText).toContain("const value = 2;");
    expect(diff.added).toBeGreaterThan(0);

    expect(state.plan).toHaveLength(3);
    const lastEntry = state.conversation.finalized.at(-1);
    expect(lastEntry?.role).toBe("agent");
    expect(lastEntry?.stopReason).toBe("end_turn");

    const methods = requestMethods(app);
    expect(methods).toContain("initialize");
    expect(methods).toContain("session/new");
    expect(methods.filter((method) => method === "session/prompt")).toHaveLength(1);

    await stopAndAssertClean(app, agentPid);
  });

  it("approves a permission request with allow_once and the turn ends", async () => {
    const app = await startScenario("permission");
    const agentPid = app.runtime.pid;
    const asked: string[] = [];

    const unsubscribe = app.runtime.permissions.subscribe((event) => {
      if (event.type !== "request") return;
      asked.push(event.request.id);
      expect(event.request.dangerous).toBe(true);
      expect(event.request.options.map((option) => option.optionId)).toContain("allow_once");
      app.runtime.permissions.answer(event.request.id, "allow_once");
    });

    try {
      const result = await app.runtime.submit("run tests");
      expect(result?.stopReason).toBe("end_turn");
    } finally {
      unsubscribe();
    }

    expect(asked).toHaveLength(1);
    expect(app.runtime.permissions.pendingCount).toBe(0);
    expect(eventsOf(app).filter((event) => event.event === "permission_outcome")).toEqual([
      { event: "permission_outcome", outcome: "selected", optionId: "allow_once" },
    ]);
    const state = app.runtime.store.getState();
    expect(state.lastStopReason).toBe("end_turn");
    expect(textOf(state)).toContain("Permission granted.");

    await stopAndAssertClean(app, agentPid);
  });

  it("rejects a permission request with reject_once and records the refusal", async () => {
    const app = await startScenario("permission");
    const agentPid = app.runtime.pid;

    const unsubscribe = app.runtime.permissions.subscribe((event) => {
      if (event.type !== "request") return;
      app.runtime.permissions.answer(event.request.id, "reject_once");
    });

    try {
      const result = await app.runtime.submit("run tests");
      expect(result?.stopReason).toBe("refusal");
    } finally {
      unsubscribe();
    }

    expect(eventsOf(app).filter((event) => event.event === "permission_outcome")).toEqual([
      { event: "permission_outcome", outcome: "cancelled", optionId: null },
    ]);
    const state = app.runtime.store.getState();
    expect(state.lastStopReason).toBe("refusal");
    expect(textOf(state)).toContain("Permission denied.");

    await stopAndAssertClean(app, agentPid);
  });

  it("serves in-root fs reads and writes through the agent", async () => {
    const app = await startScenario("fs");
    const agentPid = app.runtime.pid;

    const result = await app.runtime.submit("touch files");
    expect(result?.stopReason).toBe("end_turn");
    expect(textOf(app.runtime.store.getState())).toContain(
      "fs read ok: true, fs write ok: true",
    );
    expect(readFileSync(join(app.project, "out.txt"), "utf8")).toBe(
      "written by fake-agent\n",
    );

    const events = eventsOf(app);
    expect(events.some((event) => event.event === "fs_read_ok")).toBe(true);
    expect(events.some((event) => event.event === "fs_write_ok")).toBe(true);
    expect(events.some((event) => event.event === "fs_read_error")).toBe(false);
    expect(events.some((event) => event.event === "fs_write_error")).toBe(false);

    await stopAndAssertClean(app, agentPid);
  });

  it("denies absolute and traversal fs requests and keeps the conversation alive", async () => {
    const app = await startScenario("fs-escape");
    const agentPid = app.runtime.pid;

    const result = await app.runtime.submit("escape the root");
    expect(result?.stopReason).toBe("end_turn");
    expect(textOf(app.runtime.store.getState())).toContain(
      "fs escape requests denied: 2/2",
    );

    const events = eventsOf(app);
    const denied = events.filter((event) => event.event === "fs_escape_denied");
    expect(denied).toHaveLength(2);
    expect(events.some((event) => event.event === "fs_escape_allowed")).toBe(false);
    expect(denied.map((event) => event.path)).toContain("/etc/passwd");
    expect(denied.map((event) => event.path)).toContain(
      join(app.project, "..", "escape.txt"),
    );
    for (const event of denied) expect(event.code).toBe(-32602);
    expect(app.runtime.client.status).toBe("ready");

    await stopAndAssertClean(app, agentPid);
  });

  it("runs the terminal lifecycle, exercises kill and leaves no terminal process", async () => {
    const app = await startScenario("terminal");
    const agentPid = app.runtime.pid;
    expect(sleeperPids(app.project)).toEqual([]);

    const result = await app.runtime.submit("use the terminal");
    expect(result?.stopReason).toBe("end_turn");
    expect(textOf(app.runtime.store.getState())).toContain("terminal exit code: 0");

    const events = eventsOf(app);
    const names = events.map((event) => event.event);
    expect(names).toContain("terminal_created");
    expect(names).toContain("terminal_output");
    expect(names).toContain("terminal_exit");
    expect(names).toContain("terminal_killed");
    expect(names).not.toContain("terminal_error");
    const exitEvent = events.find((event) => event.event === "terminal_exit");
    expect(exitEvent?.exitCode).toBe(0);
    const killedEvent = events.find((event) => event.event === "terminal_killed");
    expect(killedEvent?.command).toBe("sleep 30");

    // Both terminals were released by the agent (echo exited, sleep was killed).
    expect(app.runtime.client.terminalHost?.count).toBe(0);
    expect(sleeperPids(app.project)).toEqual([]);

    await stopAndAssertClean(app, agentPid);
    expect(sleeperPids(app.project)).toEqual([]);
  });

  it("cancels a live turn mid-stream and resolves the prompt as cancelled", async () => {
    const app = await startScenario("cancel");
    const agentPid = app.runtime.pid;

    const pending = app.runtime.submit("cancel me");
    await waitFor(
      () => textSegmentsOf(app.runtime.store.getState()).length > 0,
      5_000,
      "the first streamed chunk",
    );
    app.runtime.cancel();

    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
    const state = app.runtime.store.getState();
    expect(state.lastStopReason).toBe("cancelled");
    expect(
      state.conversation.finalized.some(
        (entry) => entry.stopReason === "cancelled" || entry.role === "system",
      ),
    ).toBe(true);
    expect(eventsOf(app).some((event) => event.event === "session_cancel")).toBe(true);

    await stopAndAssertClean(app, agentPid);
  });

  it("surfaces an agent JSON-RPC error as an AppError without breaking the app", async () => {
    const app = await startScenario("error");
    const agentPid = app.runtime.pid;

    // submit() is the UI path: it converts the failure into a handled null turn.
    const handled = await app.runtime.submit("rate limit me");
    expect(handled).toBeNull();

    // The session API still rejects with the typed protocol error.
    const error: unknown = await app.runtime.session
      .prompt("rate limit me")
      .catch((reason: unknown) => reason);
    expect(isAppError(error)).toBe(true);
    if (!isAppError(error)) throw new Error("expected an AppError");
    expect(error.code).toBe("protocol");
    expect(error.message).toMatch(/Rate limit exceeded/);

    expect(app.runtime.client.status).toBe("ready");
    expect(app.runtime.store.getState().connection.status).toBe("ready");

    await stopAndAssertClean(app, agentPid);
  });

  it("detects an agent crash, surfaces the disconnect and reaps the process", async () => {
    const app = await startScenario("crash");
    const agentPid = app.runtime.pid;

    const handled = await app.runtime.submit("crash please");
    expect(handled).toBeNull();

    await waitFor(
      () => app.runtime.store.getState().connection.status === "failed",
      5_000,
      "the failed connection state",
    );
    await expect(app.runtime.done).resolves.toBeUndefined();
    expect(app.runtime.client.status).toBe("failed");
    // Exit notification and OS reaping can lag the disconnect by a tick.
    await waitFor(
      () => !isAlive(agentPid),
      5_000,
      "the crashed agent process to be reaped",
    );
    expect(isAlive(agentPid)).toBe(false);
    expect(app.manager.liveCount).toBe(0);

    await app.app.stop("crash-teardown");
    expect(app.runtime.store.getState().connection.status).toBe("closed");
    expect(isAlive(agentPid)).toBe(false);
  });
});

describe("client crash leaves no orphaned agent", () => {
  it("kills the client process and the agent exits on stdin EOF", async () => {
    const launched = crashRunner;
    if (launched === null) throw new Error("the client-crash runner was not launched");
    const project = launched.project;

    const pids = await waitForPidFile(launched.pidFile, RUNNER_START_TIMEOUT_MS, launched.stderrText);
    if (typeof pids.error === "string") {
      throw new Error(`client runner failed: ${pids.error}`);
    }
    if (typeof pids.clientPid !== "number" || typeof pids.agentPid !== "number") {
      throw new Error("client runner did not report both pids");
    }
    const client = pids.clientPid;
    const agent = pids.agentPid;
    expect(isAlive(client)).toBe(true);
    expect(isAlive(agent)).toBe(true);

    // The client completed the handshake before writing the pid file; the turn
    // may still be starting, so wait for the prompt request to land in the log.
    await waitFor(
      () =>
        readJsonl<{ method: string }>(join(project, ".fake-requests.jsonl")).some(
          (entry) => entry.method === "session/prompt",
        ),
      5_000,
      "session/prompt in the fake agent request log",
    );
    expect(
      readJsonl<FakeEvent>(join(project, ".fake-events.jsonl")).some(
        (event) => event.event === "session_new",
      ),
    ).toBe(true);

    process.kill(client, "SIGKILL");
    await waitFor(
      () => !isAlive(agent),
      5_000,
      "the orphaned agent to exit after its client was SIGKILLed",
    );
    expect(isAlive(agent)).toBe(false);
  }, CRASH_TEST_TIMEOUT_MS);
});

interface RunnerPidFile {
  readonly clientPid?: number;
  readonly agentPid?: number;
  readonly error?: string;
}

async function waitForPidFile(
  path: string,
  timeoutMs: number,
  stderr: () => string,
): Promise<RunnerPidFile> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as RunnerPidFile;
      if (parsed !== null && typeof parsed === "object") return parsed;
    } catch {
      // File not written yet (or mid-write); keep polling.
    }
    await sleep(25);
  }
  const tail = stderr();
  throw new Error(
    `client runner did not write ${path} within ${timeoutMs}ms` +
      (tail.length > 0 ? `; stderr: ${tail.slice(-500)}` : ""),
  );
}

describe("store resilience and auth", () => {
  it("survives an unknown session update and an unknown notification method", async () => {
    const app = await startScenario("unknown-update");
    const agentPid = app.runtime.pid;
    const unknownMethods: string[] = [];
    const unsubscribe = app.runtime.client.onUnknownNotification((event) => {
      unknownMethods.push(event.method);
    });

    try {
      const result = await app.runtime.submit("unknown updates");
      expect(result?.stopReason).toBe("end_turn");
    } finally {
      unsubscribe();
    }

    expect(unknownMethods).toContain("x/fake_unknown");
    expect(textOf(app.runtime.store.getState())).toContain("survived unknown updates.");
    expect(app.runtime.client.status).toBe("ready");
    // The SDK drops the unknown sessionUpdate before our reducer sees it, so the
    // layered fallback may stay empty; the guarantee under test is no crash.
    expect(Array.isArray(app.runtime.store.getState().unknownUpdates)).toBe(true);

    await stopAndAssertClean(app, agentPid);
  });

  it("surfaces auth-required as AuthError with the official setup hint and no secrets", async () => {
    const decoyHome = mkdtempSync(join(TMP_ROOT, "e2e-home-"));
    // audit-mandate:allow decoy fixture proving credentials are never surfaced
    const decoySecret = "e2e-decoy-credential-value";
    mkdirSync(join(decoyHome, ".vibe"), { recursive: true });
    writeFileSync(
      join(decoyHome, ".vibe", ".env"),
      `MISTRAL_API_KEY=${decoySecret}\n`, // audit-mandate:allow decoy key, never read by the client
    );

    try {
      const app = createScenario("auth-required", { spawnEnv: { HOME: decoyHome } });

      const error: unknown = await app.app.start().catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(AuthRequiredError);
      expect(isAppError(error)).toBe(true);
      if (!isAppError(error)) throw new Error("expected an AppError");
      expect(error.code).toBe("auth-required");
      expect(error.message).toMatch(/vibe auth login/);
      expect(error.message).toMatch(/docs\.mistral\.ai\/vibe\/code\/cli\/install-setup/);
      expect(error.message).not.toContain(decoySecret);
      expect(error.message).not.toContain("MISTRAL_API_KEY"); // audit-mandate:allow asserts the key name is absent

      const methods = requestMethods(app);
      expect(methods).toContain("session/new");
      expect(methods).not.toContain("authenticate");
      expect(methods).not.toContain("session/prompt");

      await app.app.stop("auth-teardown");
      expect(app.manager.liveCount).toBe(0);
    } finally {
      rmSync(decoyHome, { recursive: true, force: true });
    }
  });
});

describe("--check diagnostic", () => {
  it("handshakes only, reports capabilities and leaves no orphan", async () => {
    const project = mkdtempSync(join(TMP_ROOT, "e2e-check-"));
    const logPath = join(project, ".fake-requests.jsonl");
    const lines: string[] = [];

    try {
      const result = await runCheck({
        projectDir: project,
        executablePath: process.execPath,
        args: [FAKE_AGENT, "--scenario", "log-requests"],
        spawnEnv: { FAKE_AGENT_LOG: logPath, FAKE_AGENT_LOG_RESET: "1" },
        stdout: (line) => lines.push(line),
        logger: NULL_LOGGER,
        version: "0.0.0-e2e",
        timeoutMs: TIMEOUT_MS,
      });

      const output = lines.join("\n");
      expect(result.exitCode).toBe(0);
      expect(result.summary).toBe("ok");
      expect(output).toContain("protocolVersion: 1");
      expect(output).toContain("agentInfo.name: fake-vibe");
      expect(output).toContain("clientCapabilities:");
      expect(output).toContain('"terminal":true');
      expect(output).toContain("result: ok");

      const methods = readJsonl<{ method: string }>(logPath).map((entry) => entry.method);
      expect(methods).toEqual(["initialize"]);

      expect(result.pid).not.toBeNull();
      expect(isAlive(result.pid ?? -1)).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});
