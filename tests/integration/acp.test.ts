/**
 * Integration tests: the ACP client against the fake agent subprocess.
 *
 * Every scenario spawns `tests/fake-agent/fake-agent.mjs` through the real
 * ProcessManager, so transport, process and protocol behavior are exercised end
 * to end. The fake agent records request and behavior events to JSONL files in
 * the temp project; those files are the assertions' source of truth.
 */

import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import { AuthRequiredError, ConnectionClosedError } from "../../src/core/errors.js";
import type { Logger } from "../../src/core/logging.js";
import { ProcessManager, type ManagedProcessHandle } from "../../src/process/index.js";
import {
  AcpClient,
  buildRootSet,
  createFsMethods,
  createTerminalHost,
  type SessionUpdateEvent,
  type TerminalHost,
} from "../../src/acp/index.js";

const TMP_ROOT = tmpdir();
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

interface LogRecord {
  readonly level: string;
  readonly message: string;
  readonly fields?: Readonly<Record<string, unknown>>;
}

interface MemoryLogger extends Logger {
  readonly records: LogRecord[];
}

function createLogger(): MemoryLogger {
  const records: LogRecord[] = [];
  const write = (level: string, message: string, fields?: Readonly<Record<string, unknown>>) => {
    records.push(fields === undefined ? { level, message } : { level, message, fields });
  };
  const logger: MemoryLogger = {
    records,
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
    child: () => logger,
    flush: async () => undefined,
    destination: join(TMP_ROOT, "acp-integration.log"),
  };
  return logger;
}

interface Harness {
  readonly project: string;
  readonly handle: ManagedProcessHandle;
  readonly manager: ProcessManager;
  readonly client: AcpClient;
  readonly logger: MemoryLogger;
  readonly terminal: TerminalHost;
  events(): FakeEvent[];
  requests(): readonly string[];
  cleanup(): Promise<void>;
}

interface HarnessOptions {
  readonly fsPaths?: readonly string[] | ((project: string) => readonly string[]);
  readonly prepare?: (project: string) => void;
}

const harnesses: Harness[] = [];

async function startHarness(scenario: string, options: HarnessOptions = {}): Promise<Harness> {
  const project = mkdtempSync(join(TMP_ROOT, "acp-int-"));
  options.prepare?.(project);
  writeFileSync(join(project, "hello.txt"), "hello\n");
  const fsPaths =
    typeof options.fsPaths === "function" ? options.fsPaths(project) : options.fsPaths;

  const eventsPath = join(project, ".fake-events.jsonl");
  const logPath = join(project, ".fake-requests.jsonl");

  const manager = new ProcessManager({ startupTimeoutMs: 10_000 });
  const handle = await manager.spawnAgent({
    executable: process.execPath,
    args: [FAKE_AGENT, "--scenario", scenario],
    cwd: project,
    env: {
      FAKE_AGENT_EVENTS: eventsPath,
      FAKE_AGENT_LOG: logPath,
      FAKE_AGENT_LOG_RESET: "1",
      ...(fsPaths === undefined ? {} : { FAKE_AGENT_FS_PATHS: fsPaths.join(",") }),
    },
    label: "fake-agent",
  });

  const rootSet = await buildRootSet({ cwd: project });
  const terminal = createTerminalHost({ rootSet });
  const logger = createLogger();
  const client = new AcpClient({
    process: handle,
    clientInfo: { name: "opencode-acp-client-test", version: "0.0.0" },
    projectRoot: project,
    handlers: {
      fs: createFsMethods({ rootSet }),
      terminal,
    },
    logger,
    requestTimeoutMs: 10_000,
  });
  await client.start();

  const harness: Harness = {
    project,
    handle,
    manager,
    client,
    logger,
    terminal,
    events: () => readJsonl<FakeEvent>(eventsPath),
    requests: () => readJsonl<{ method: string }>(logPath).map((entry) => entry.method),
    cleanup: async () => {
      await client.close();
      await manager.shutdown(handle, {
        stdinEndWaitMs: 500,
        termWaitMs: 500,
        killWaitMs: 500,
        postExitDrainMs: 50,
      });
      manager.killAllSync();
      rmSync(project, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

function readJsonl<T>(path: string): T[] {
  try {
    const text = readFileSync(path, "utf8");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    try {
      await harness.cleanup();
    } catch {
      harness.manager.killAllSync();
    }
  }
});

async function openSession(harness: Harness): Promise<string> {
  const response = await harness.client.request<acp.NewSessionResponse>(
    acp.methods.agent.session.new,
    { cwd: harness.project, mcpServers: [] },
  );
  return response.sessionId;
}

async function prompt(
  harness: Harness,
  sessionId: string,
  text = "hello",
): Promise<{ result: acp.PromptResponse; updates: SessionUpdateEvent[] }> {
  const updates: SessionUpdateEvent[] = [];
  const unsubscribe = harness.client.onUpdate((event) => {
    if (event.sessionId === sessionId) updates.push(event);
  });
  try {
    const result = await harness.client.request<acp.PromptResponse>(
      acp.methods.agent.session.prompt,
      { sessionId, prompt: [{ type: "text", text }] },
    );
    return { result, updates };
  } finally {
    unsubscribe();
  }
}

function textOf(updates: readonly SessionUpdateEvent[]): string {
  let text = "";
  for (const event of updates) {
    const update = event.update;
    if (update.sessionUpdate !== "agent_message_chunk") continue;
    if (update.content.type !== "text") continue;
    text += update.content.text;
  }
  return text;
}

describe("ACP client against the fake agent", () => {
  it("completes initialize and streams a prompt with the exact advertised capabilities", async () => {
    const harness = await startHarness("stream");

    expect(harness.client.protocolVersion).toBe(1);
    expect(harness.client.agentInfo).toEqual({
      name: "fake-vibe",
      version: "0.0.0-test",
      title: "Fake Vibe (test)",
    });
    expect(harness.client.ledger?.advertised).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    });
    expect(harness.client.supports("session.load")).toBe(true);
    expect(harness.client.supports("session.list")).toBe(true);

    const sessionId = await openSession(harness);
    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("end_turn");
    expect(textOf(updates)).toContain("Hello from the fake agent.");
    const tags = updates.map((event) => event.update.sessionUpdate);
    expect(tags).toContain("tool_call");
    expect(tags).toContain("plan");
    expect(harness.requests()).toContain("initialize");
    expect(harness.requests()).toContain("session/new");
    expect(harness.requests()).toContain("session/prompt");
  });

  it("surfaces an unauthenticated session/new as an actionable auth error", async () => {
    const harness = await startHarness("auth-required");
    expect(harness.client.protocolVersion).toBe(1);

    await expect(openSession(harness)).rejects.toBeInstanceOf(AuthRequiredError);
    await expect(openSession(harness)).rejects.toThrow(/vibe-acp --setup/);
    // Authentication is enforced by the agent at session/new, not at initialize.
    expect(harness.requests()).not.toContain("session/prompt");
  });

  it("serves an in-root fs read and write", async () => {
    const harness = await startHarness("fs");
    const sessionId = await openSession(harness);
    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("end_turn");
    expect(textOf(updates)).toContain("fs read ok: true, fs write ok: true");
    expect(readFileSync(join(harness.project, "out.txt"), "utf8")).toBe("written by fake-agent\n");
    const events = harness.events().map((event) => event.event);
    expect(events).toContain("fs_read_ok");
    expect(events).toContain("fs_write_ok");
    expect(events).not.toContain("fs_read_error");
  });

  it("denies absolute, traversal and symlink-escape reads while the agent keeps running", async () => {
    const outside = mkdtempSync(join(TMP_ROOT, "acp-int-outside-"));
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    const harness = await startHarness("fs-escape", {
      prepare: (project) => {
        symlinkSync(join(outside, "secret.txt"), join(project, "escape-link.txt"));
      },
      fsPaths: (project) => [join(project, "escape-link.txt")],
    });

    try {
      const sessionId = await openSession(harness);
      const { result, updates } = await prompt(harness, sessionId);

      expect(result.stopReason).toBe("end_turn");
      expect(textOf(updates)).toContain("fs escape requests denied: 3/3");
      const events = harness.events();
      const denied = events.filter((event) => event.event === "fs_escape_denied");
      expect(denied).toHaveLength(3);
      expect(events.some((event) => event.event === "fs_escape_allowed")).toBe(false);
      for (const event of denied) expect(event.code).toBe(-32602);
      expect(harness.client.status).toBe("ready");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("runs the full terminal lifecycle and leaves no terminal behind", async () => {
    const harness = await startHarness("terminal");
    const sessionId = await openSession(harness);
    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("end_turn");
    expect(textOf(updates)).toContain("terminal exit code: 0");
    const events = harness.events().map((event) => event.event);
    expect(events).toContain("terminal_created");
    expect(events).toContain("terminal_output");
    expect(events).toContain("terminal_exit");
    expect(events).toContain("terminal_killed");
    expect(events).not.toContain("terminal_error");
    // Both terminals were released by the agent, and nothing is orphaned.
    expect(harness.terminal.count).toBe(0);

    await harness.client.close();
    expect(harness.terminal.count).toBe(0);
    expect(harness.client.status).toBe("closed");
  });

  it("detects a mid-stream crash, rejects pending requests and closes cleanly", async () => {
    const harness = await startHarness("crash");
    const sessionId = await openSession(harness);

    const disconnects: boolean[] = [];
    harness.client.onDisconnect((event) => disconnects.push(event.intentional));

    const pending = harness.client.request<acp.PromptResponse>(
      acp.methods.agent.session.prompt,
      { sessionId, prompt: [{ type: "text", text: "crash" }] },
    );
    await expect(pending).rejects.toBeInstanceOf(ConnectionClosedError);

    expect(harness.client.status).toBe("failed");
    expect(disconnects).toEqual([false]);

    const exit = await harness.handle.exited;
    expect(exit.code).toBe(1);
    expect(harness.handle.running).toBe(false);
    expect(harness.manager.liveCount).toBe(0);

    await expect(
      harness.client.request(acp.methods.agent.session.new, {
        cwd: harness.project,
        mcpServers: [],
      }),
    ).rejects.toBeInstanceOf(ConnectionClosedError);
    await expect(harness.client.close()).resolves.toBeUndefined();
  });

  it("survives an unknown session update and an unknown notification method", async () => {
    const harness = await startHarness("unknown-update");
    const sessionId = await openSession(harness);
    const unknown: string[] = [];
    harness.client.onUnknownNotification((event) => unknown.push(event.method));

    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("end_turn");
    expect(textOf(updates)).toContain("survived unknown updates.");
    expect(unknown).toContain("x/fake_unknown");
    expect(harness.client.status).toBe("ready");
    expect(
      harness.logger.records.some(
        (record) => record.level === "warn" && record.message === "unknown agent notification",
      ),
    ).toBe(true);
  });

  it("records an agent without session capabilities as unsupported", async () => {
    const harness = await startHarness("no-caps");

    expect(harness.client.supports("session.load")).toBe(false);
    expect(harness.client.supports("session.list")).toBe(false);
    expect(harness.client.supports("session.close")).toBe(false);
    expect(harness.client.ledger?.advertised).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    });
  });
});
