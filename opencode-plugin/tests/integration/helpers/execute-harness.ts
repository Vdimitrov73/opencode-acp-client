import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import type { Result, ToolContext } from "@opencode/plugin/promise/tool";
import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import { NULL_LOGGER } from "../../../../src/logging/index.js";
import { createExecute } from "../../../src/execute.js";
import { createSemaphore } from "../../../src/semaphore.js";

/** The single fake-agent implementation, spawned read-only from the repo. */
export const FAKE_AGENT = fileURLToPath(
  new URL("../../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);

export const TMP_ROOT = "/tmp/opencode";

export interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

export function makeProject(prefix: string): string {
  return mkdtempSync(join(TMP_ROOT, `${prefix}-`));
}

export function readJsonl<T>(path: string): T[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

/** POSIX liveness probe; a reaped child fails ESRCH. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface Invocation {
  pid: number;
  readonly logPath: string;
  readonly eventsPath: string;
  readonly log: () => Array<{ kind: string; method: string; id: number | null }>;
  readonly events: () => FakeEvent[];
}

export interface HarnessOptions {
  /** One or more fake-agent scenarios (a prompt scenario plus modifiers). */
  readonly scenarios: readonly string[];
  readonly project: string;
  readonly concurrency?: number;
  /** Extra fake-agent flags, e.g. ["--error-code", "-32603"]. */
  readonly agentArgs?: readonly string[];
  readonly executionTimeoutMs?: number;
  readonly permissionTimeoutMs?: number;
  /** Replaces ctx.permission.assert; defaults to "the user allows". */
  readonly assertImpl?: (input: unknown) => Promise<void>;
  /** Replaces the fake-agent-spawning factory (F1/F2 fixtures). */
  readonly createAgentOverride?: (
    core: VibeCoreOptions,
    index: number,
  ) => Promise<VibeAgent>;
}

export interface Harness {
  readonly execute: (input: unknown, context: ToolContext) => Promise<Result>;
  readonly context: ToolContext;
  readonly abort: AbortController;
  readonly asserts: unknown[];
  readonly progressCalls: Array<Record<string, unknown>>;
  readonly invocations: Invocation[];
  readonly agents: VibeAgent[];
  readonly sessionGet: ReturnType<typeof vi.fn>;
  readonly logPathFor: (index: number) => string;
  readonly eventsPathFor: (index: number) => string;
}

/**
 * Builds the real execute path with only the facade factory injected (the
 * documented test seam). Every invocation spawns its own fake-agent process
 * with its own log/events files, so no test can read another's wire traffic.
 */
export function createHarness(options: HarnessOptions): Harness {
  const abort = new AbortController();
  const asserts: unknown[] = [];
  const progressCalls: Array<Record<string, unknown>> = [];
  const invocations: Invocation[] = [];
  const agents: VibeAgent[] = [];
  const logPathFor = (index: number): string => join(options.project, `.log-${index}.jsonl`);
  const eventsPathFor = (index: number): string => join(options.project, `.events-${index}.jsonl`);

  const assertImpl = options.assertImpl ?? (async () => undefined);
  const sessionGet = vi.fn(async () => ({
    location: { directory: options.project },
  }));

  const ctx = {
    location: { directory: "/plugin/install/dir" },
    session: { get: sessionGet },
    permission: {
      assert: async (input: unknown) => {
        asserts.push(input);
        return assertImpl(input);
      },
    },
  };

  let createCount = 0;
  const createAgent = async (core: VibeCoreOptions): Promise<VibeAgent> => {
    const index = createCount;
    createCount += 1;
    if (options.createAgentOverride !== undefined) {
      return options.createAgentOverride(core, index);
    }
    const logPath = logPathFor(index);
    const eventsPath = eventsPathFor(index);
    // Recorded before the facade starts so a startup failure still leaves its
    // wire log readable by the test.
    const invocation: Invocation = {
      pid: -1,
      logPath,
      eventsPath,
      log: () => readJsonl(logPath),
      events: () => readJsonl<FakeEvent>(eventsPath),
    };
    invocations.push(invocation);
    const agent = await createVibeAgent({
      ...core,
      executablePath: process.execPath,
      args: [
        FAKE_AGENT,
        ...options.scenarios.flatMap((name) => ["--scenario", name]),
        ...(options.agentArgs ?? []),
      ],
      env: {
        FAKE_AGENT_LOG: logPath,
        FAKE_AGENT_EVENTS: eventsPath,
        FAKE_AGENT_LOG_RESET: "1",
      },
      clientInfo: { name: "plugin-integration", version: "0.0.0" },
      logger: NULL_LOGGER,
      config: { startupTimeoutMs: 15_000, requestTimeoutMs: 15_000 },
    });
    agents.push(agent);
    invocation.pid = agent.pid;
    return agent;
  };

  const execute = createExecute({
    ctx: ctx as never,
    semaphore: createSemaphore(options.concurrency ?? 1),
    trackProcessManager: () => () => undefined,
    createAgent,
    ...(options.executionTimeoutMs === undefined ? {} : { executionTimeoutMs: options.executionTimeoutMs }),
    ...(options.permissionTimeoutMs === undefined ? {} : { permissionTimeoutMs: options.permissionTimeoutMs }),
  });

  const context = {
    sessionID: "ses_test",
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: abort.signal,
    progress: async (update: Record<string, unknown>) => {
      progressCalls.push(update);
    },
  } as unknown as ToolContext;

  return {
    execute,
    context,
    abort,
    asserts,
    progressCalls,
    invocations,
    agents,
    sessionGet,
    logPathFor,
    eventsPathFor,
  };
}

export function resultText(result: Result): string {
  return typeof result.content === "string" ? result.content : "";
}

export function resultStatus(result: Result): unknown {
  return (result.metadata as Record<string, unknown> | undefined)?.["status"];
}

/** Asserts the harness reaped every subprocess it spawned. */
export async function disposeAll(harness: Harness): Promise<void> {
  for (const agent of harness.agents) {
    try {
      await agent.dispose();
    } catch {
      // Each test asserts its own teardown; cleanup continues regardless.
    }
  }
}
