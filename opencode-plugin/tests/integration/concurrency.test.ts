/**
 * Isolation T1-T4 (research/testing.md section 6) and F9/F10.
 *
 * T1 slot=1 serialization, T2 no cross-talk on abort, T3 slot release when
 * createVibeAgent throws, T4 plugin shutdown mid-invocation still disposes the
 * in-flight subprocess. T4 goes through the real `plugin.setup` wiring: the
 * only test-side affordance is discovery, satisfied by a `vibe-acp` shim on
 * PATH that loads the fake agent in-process.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import plugin from "../../src/index.js";
import { NULL_LOGGER } from "../../../src/logging/index.js";
import {
  createHarness,
  disposeAll,
  FAKE_AGENT,
  isAlive,
  makeProject,
  readJsonl,
  resultStatus,
  resultText,
  type Harness,
} from "./helpers/execute-harness.js";

const projects: string[] = [];
const harnesses: Harness[] = [];
const agents: VibeAgent[] = [];

function project(prefix: string): string {
  const dir = makeProject(prefix);
  projects.push(dir);
  return dir;
}

function harness(options: Parameters<typeof createHarness>[0]): Harness {
  const created = createHarness(options);
  harnesses.push(created);
  return created;
}

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try {
      await agent.dispose();
    } catch {
      // Best effort.
    }
  }
  for (const created of harnesses.splice(0)) await disposeAll(created);
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function methods(logPath: string): string[] {
  return readJsonl<{ method: string }>(logPath).map((entry) => entry.method);
}

function makeContext(signal: AbortSignal): ToolContext {
  return {
    sessionID: "ses_test",
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal,
    progress: async () => undefined,
  } as unknown as ToolContext;
}

/** Factory that records the spawn/dispose order and lets each call pick args. */
function recordingFactory(
  order: string[],
  argsFor: (index: number) => readonly string[] | Error,
  dir: string,
  spawned: VibeAgent[],
): NonNullable<Parameters<typeof createHarness>[0]["createAgentOverride"]> {
  return async (core: VibeCoreOptions, index: number) => {
    const args = argsFor(index);
    if (args instanceof Error) throw args;
    const agent = await createVibeAgent({
      ...core,
      executablePath: process.execPath,
      args: [...args],
      env: {
        FAKE_AGENT_LOG: join(dir, `t.log-${index}.jsonl`),
        FAKE_AGENT_LOG_RESET: "1",
      },
      logger: NULL_LOGGER,
      config: { startupTimeoutMs: 15_000, requestTimeoutMs: 15_000 },
    });
    agents.push(agent);
    spawned.push(agent);
    order.push(`spawn-${index}`);
    const originalDispose = agent.dispose.bind(agent);
    (agent as unknown as { dispose: () => Promise<void> }).dispose = async () => {
      await originalDispose();
      order.push(`dispose-${index}`);
    };
    return agent;
  };
}

function fakeArgs(scenario?: string): readonly string[] {
  return scenario === undefined ? [FAKE_AGENT] : [FAKE_AGENT, "--scenario", scenario];
}

describe("T1: slot=1 serializes two concurrent executes", () => {
  it("B's spawn starts only after A's dispose, with distinct pids and logs", async () => {
    const dir = project("t1");
    const order: string[] = [];
    const spawned: VibeAgent[] = [];
    const created = harness({
      project: dir,
      scenarios: [],
      createAgentOverride: recordingFactory(
        order,
        (index) => (index === 0 ? fakeArgs() : fakeArgs("stream")),
        dir,
        spawned,
      ),
    });

    const [first, second] = await Promise.all([
      created.execute({ task: "first" }, makeContext(new AbortController().signal)),
      created.execute({ task: "second" }, makeContext(new AbortController().signal)),
    ]);

    expect(resultStatus(first)).toBe("completed");
    expect(resultStatus(second)).toBe("completed");
    expect(order).toEqual(["spawn-0", "dispose-0", "spawn-1", "dispose-1"]);
    expect(spawned).toHaveLength(2);
    expect(spawned[0]?.pid).not.toBe(spawned[1]?.pid);
    expect(spawned[0]?.executablePath).toBe(process.execPath);
    // Each invocation produced its own final text: no shared state.
    expect(resultText(first)).toContain("Hello from fake-vibe.");
    expect(resultText(second)).toContain("Done.");
    for (const used of spawned) {
      expect(isAlive(used.pid)).toBe(false);
      expect(used.processManager.liveCount).toBe(0);
      expect(used.store.getState().connection.status).toBe("closed");
    }
  });
});

describe("T2: aborting A never touches B", () => {
  it("A's cancel stays in A's log and B completes untouched", async () => {
    const dir = project("t2");
    const order: string[] = [];
    const spawned: VibeAgent[] = [];
    const created = harness({
      project: dir,
      scenarios: [],
      createAgentOverride: recordingFactory(
        order,
        (index) => (index === 0 ? fakeArgs("permission") : fakeArgs()),
        dir,
        spawned,
      ),
      // A's approval never settles; only A's abort can answer it.
      assertImpl: () => new Promise<void>(() => undefined),
    });

    const abortA = new AbortController();
    const pendingA = created.execute({ task: "a" }, makeContext(abortA.signal));
    await waitFor(() => created.asserts.length === 1, 10_000, "A's permission assert");

    const pendingB = created.execute({ task: "b" }, makeContext(new AbortController().signal));
    abortA.abort();
    const [first, second] = await Promise.all([pendingA, pendingB]);

    expect(resultStatus(first)).toBe("cancelled");
    expect(resultStatus(second)).toBe("completed");
    expect(order).toEqual(["spawn-0", "dispose-0", "spawn-1", "dispose-1"]);

    const logA = join(dir, "t.log-0.jsonl");
    const logB = join(dir, "t.log-1.jsonl");
    expect(methods(logA)).toContain("session/cancel");
    expect(methods(logB)).not.toContain("session/cancel");
    expect(methods(logB)).toContain("session/prompt");
    // Only A ever asked for a permission.
    expect(created.asserts).toHaveLength(1);
    expect(spawned).toHaveLength(2);
    for (const used of spawned) {
      expect(isAlive(used.pid)).toBe(false);
    }
  });
});

describe("T3: a failed createVibeAgent releases the slot", () => {
  it("A (nonexistent executable) fails, then B still runs to completion", async () => {
    const dir = project("t3");
    const created = harness({
      project: dir,
      scenarios: [],
      createAgentOverride: async (core: VibeCoreOptions, index: number) => {
        if (index === 0) {
          return createVibeAgent({
            ...core,
            executablePath: join(dir, "no-such-dir", "vibe-acp"),
            logger: NULL_LOGGER,
            config: { startupTimeoutMs: 5_000, requestTimeoutMs: 5_000 },
          });
        }
        return createVibeAgent({
          ...core,
          executablePath: process.execPath,
          args: [FAKE_AGENT],
          env: { FAKE_AGENT_LOG: join(dir, "t3-b.jsonl"), FAKE_AGENT_LOG_RESET: "1" },
          logger: NULL_LOGGER,
          config: { startupTimeoutMs: 15_000, requestTimeoutMs: 15_000 },
        });
      },
    });

    // Sequential: the first call must not hold the only slot.
    const first = await created.execute({ task: "first" }, makeContext(new AbortController().signal));
    expect(resultStatus(first)).toBe("failed");
    const second = await created.execute({ task: "second" }, makeContext(new AbortController().signal));
    expect(resultStatus(second)).toBe("completed");
    expect(methods(join(dir, "t3-b.jsonl"))).toContain("session/prompt");
  });
});

describe("T4 / F9: plugin shutdown mid-invocation still disposes", () => {
  it("the in-flight finally disposes the subprocess after setup cleanup", async () => {
    const dir = project("t4");
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const logPath = join(dir, "t4.jsonl");
    const pidPath = join(dir, "t4.pid");
    const wrapper = join(binDir, "vibe-acp");
    writeFileSync(
      wrapper,
      [
        `#!${process.execPath}`,
        "// Throwaway discovery shim: loads the repo fake agent in-process.",
        'const { writeFileSync } = require("node:fs");',
        `const fake = ${JSON.stringify(FAKE_AGENT)};`,
        `writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`,
        `process.env.FAKE_AGENT_LOG = ${JSON.stringify(logPath)};`,
        'process.env.FAKE_AGENT_LOG_RESET = "1";',
        `process.argv = [process.argv[0], fake, "--scenario", "cancel"];`,
        "import(fake).catch((error) => { console.error(error); process.exit(1); });",
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(wrapper, 0o755);

    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}:${previousPath ?? ""}`;
    const exitListeners = process.listenerCount("exit");

    try {
      const tools: Array<{ execute: (input: unknown, context: ToolContext) => Promise<unknown> }> = [];
      const disposed = vi.fn(async () => undefined);
      const ctx = {
        options: { concurrency: 1 },
        location: { directory: "/plugin/install/dir" },
        session: { get: async () => ({ location: { directory: dir } }) },
        permission: { assert: async () => undefined },
        tool: {
          transform: async (callback: (editor: unknown) => void) => {
            callback({
              add: (tool: { execute: (input: unknown, context: ToolContext) => Promise<unknown> }) =>
                tools.push(tool),
              list: () => [],
              get: () => undefined,
              namespace: () => undefined,
              update: () => undefined,
              remove: () => undefined,
            });
            return { dispose: disposed };
          },
        },
      };

      const cleanup = await plugin.setup(ctx as never);
      if (cleanup === undefined) throw new Error("setup must return a cleanup");
      const execute = tools[0]?.execute;
      if (execute === undefined) throw new Error("tool missing");

      const abort = new AbortController();
      const pending = execute({ task: "in flight" }, makeContext(abort.signal));
      await waitFor(
        () => readJsonl(logPath).some((entry) => entry.method === "session/prompt"),
        15_000,
        "session/prompt",
      );
      const agentPid = Number(readFileSync(pidPath, "utf8"));
      expect(isAlive(agentPid)).toBe(true);

      // Unload the plugin while the invocation is running.
      await cleanup();
      expect(disposed).toHaveBeenCalledTimes(1);
      expect(process.listenerCount("exit")).toBe(exitListeners);

      abort.abort();
      const result = (await pending) as { metadata?: Record<string, unknown> };
      expect(result.metadata).toMatchObject({ status: "cancelled" });
      expect(methods(logPath)).toContain("session/cancel");

      // The in-flight finally disposed the subprocess even after the unload.
      await waitFor(
        () => methods(logPath).includes("session/close"),
        10_000,
        "session/close after the in-flight dispose",
      );
      await waitFor(() => !isAlive(agentPid), 5_000, "the fake-agent process to exit");
      expect(process.listenerCount("exit")).toBe(exitListeners);
    } finally {
      process.env.PATH = previousPath;
    }
  });
});
