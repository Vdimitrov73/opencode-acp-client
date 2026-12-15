/**
 * Integration tests: the session manager against the fake agent subprocess.
 *
 * Each scenario spawns tests/fake-agent/fake-agent.mjs through the real
 * ProcessManager and a real AcpClient, so the session lifecycle is exercised
 * end to end over NDJSON. The fake agent's JSONL request/event logs are the
 * assertions' source of truth.
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthRequiredError, CapabilityError } from "../../src/core/errors.js";
import type { ViewState } from "../../src/core/state.js";
import { ProcessManager, type ManagedProcessHandle } from "../../src/process/index.js";
import { AcpClient } from "../../src/acp/index.js";
import { createStateStore, type StateStore } from "../../src/state/index.js";
import {
  AuthError,
  SessionError,
  SessionManager,
} from "../../src/session/index.js";

const TMP_ROOT = tmpdir();
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

interface Harness {
  readonly project: string;
  readonly handle: ManagedProcessHandle;
  readonly manager: ProcessManager;
  readonly client: AcpClient;
  readonly store: StateStore;
  readonly session: SessionManager;
  events(): FakeEvent[];
  requests(): readonly string[];
  cleanup(): Promise<void>;
}

interface HarnessOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const harnesses: Harness[] = [];

async function startHarness(
  scenario: string,
  options: HarnessOptions = {},
): Promise<Harness> {
  const project = mkdtempSync(join(TMP_ROOT, "session-int-"));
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
      ...(options.env ?? {}),
    },
    label: "fake-agent",
  });

  const client = new AcpClient({
    process: handle,
    clientInfo: { name: "opencode-acp-client-test", version: "0.0.0" },
    projectRoot: project,
    requestTimeoutMs: 10_000,
  });
  await client.start();
  const store = createStateStore({ projectDir: project });
  const session = new SessionManager({ client, store, cancelTimeoutMs: 2_000 });

  const harness: Harness = {
    project,
    handle,
    manager,
    client,
    store,
    session,
    events: () => readJsonl<FakeEvent>(eventsPath),
    requests: () => readJsonl<{ method: string }>(logPath).map((entry) => entry.method),
    cleanup: async () => {
      await session.shutdown().catch(() => undefined);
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

function textSegments(state: ViewState): string[] {
  const segments = [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail?.segments ?? []),
  ];
  return segments
    .filter((segment) => segment.kind === "text")
    .map((segment) => (segment.kind === "text" ? segment.text : ""));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met within timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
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

describe("session lifecycle against the fake agent", () => {
  it("creates a session with an absolute cwd and streams a prompt into the store", async () => {
    const harness = await startHarness("stream");

    // The fake request log records only method + id (see tests/fake-agent/README);
    // the cwd itself is asserted on the session_new behaviour event.
    const handle = await harness.session.newSession(
      join(harness.project, ".", "nested", ".."),
    );
    const expected = realpathSync(harness.project);

    expect(handle.cwd).toBe(expected);
    expect(isAbsolute(handle.cwd)).toBe(true);
    expect(harness.requests()).toContain("session/new");
    const created = harness.events().find((event) => event.event === "session_new");
    expect(created?.cwd).toBe(expected);
    expect(harness.store.state.activeSessionId).toBe(handle.sessionId);
    expect(harness.store.state.projectDir).toBe(expected);

    const result = await harness.session.prompt("hello");

    expect(result.stopReason).toBe("end_turn");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    const state = harness.store.state;
    expect(state.activeSessionId).toBe(handle.sessionId);
    expect(state.lastStopReason).toBe("end_turn");
    expect(state.conversation.tail).toBeNull();
    expect(state.conversation.finalized.at(-1)?.stopReason).toBe("end_turn");
    const text = textSegments(state).join(" ");
    expect(text).toContain("Hello from the fake agent.");
    expect(text).toContain("Done.");
    expect(state.toolCalls["tc-stream-1"]?.status).toBe("completed");
    expect(state.plan).toHaveLength(3);
  });

  it("cancels a live turn and records cancelled in the store", async () => {
    const harness = await startHarness("cancel");
    await harness.session.newSession(harness.project);

    const pending = harness.session.prompt("cancel me");
    await waitFor(() => textSegments(harness.store.state).length > 0, 5_000);
    harness.session.cancel();

    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
    const state = harness.store.state;
    expect(state.lastStopReason).toBe("cancelled");
    expect(
      state.conversation.finalized.some(
        (entry) => entry.stopReason === "cancelled" || entry.role === "system",
      ),
    ).toBe(true);
    expect(harness.events().some((event) => event.event === "session_cancel")).toBe(true);
  });

  it("surfaces an unauthenticated session/new as AuthError with the Vibe setup path", async () => {
    const decoyHome = mkdtempSync(join(TMP_ROOT, "session-home-"));
    // audit-mandate:allow decoy fixture proving the client never surfaces Vibe credentials
    const decoySecret = "decoy-value";
    mkdirSync(join(decoyHome, ".vibe"), { recursive: true });
    writeFileSync(
      join(decoyHome, ".vibe", ".env"),
      `MISTRAL_API_KEY=${decoySecret}\n`, // audit-mandate:allow decoy API key value, never read by the client
    );

    try {
      const harness = await startHarness("auth-required", { env: { HOME: decoyHome } });

      const error: unknown = await harness.session
        .newSession(harness.project)
        .catch((err) => err);

      expect(error).toBeInstanceOf(AuthError);
      expect(error).toBeInstanceOf(AuthRequiredError);
      const message = (error as Error).message;
      expect(message).toMatch(/vibe auth login/);
      expect(message).toMatch(/docs\.mistral\.ai\/vibe\/code\/cli\/install-setup/);
      expect(message).toMatch(/never reads/);
      expect(message).not.toContain(decoySecret);
      expect(harness.requests()).toContain("session/new");
      expect(harness.requests()).not.toContain("authenticate");
      expect(harness.requests()).not.toContain("session/prompt");
      expect(() => harness.session.getSessionId()).toThrow(SessionError);
    } finally {
      rmSync(decoyHome, { recursive: true, force: true });
    }
  });

  it("gates load/list/close on the negotiated capabilities of a no-caps agent", async () => {
    const harness = await startHarness("no-caps");
    const handle = await harness.session.newSession(harness.project);

    await expect(harness.session.list()).rejects.toBeInstanceOf(CapabilityError);
    await expect(harness.session.list()).rejects.toThrow(
      "agent does not advertise session/list",
    );
    await expect(harness.session.load(handle.sessionId)).rejects.toBeInstanceOf(
      CapabilityError,
    );
    await expect(harness.session.close()).rejects.toBeInstanceOf(CapabilityError);

    const requests = harness.requests();
    expect(requests).not.toContain("session/list");
    expect(requests).not.toContain("session/load");
    expect(requests).not.toContain("session/close");
  });

  it("loads a known session id and applies the replayed history", async () => {
    const harness = await startHarness("default");
    await harness.session.newSession(harness.project);

    const handle = await harness.session.load("sess-canned-1");

    expect(handle.sessionId).toBe("sess-canned-1");
    expect(handle.resumed).toBe(true);
    expect(harness.requests()).toContain("session/load");
    const state = harness.store.state;
    expect(state.activeSessionId).toBe("sess-canned-1");
    const text = textSegments(state).join(" ");
    expect(text).toContain("Hello from history");
    expect(text).toContain("Replayed answer.");
  });

  it("handles an unknown session/load id without losing the active session", async () => {
    const harness = await startHarness("default");
    const created = await harness.session.newSession(harness.project);

    const error: unknown = await harness.session
      .load("sess-missing")
      .catch((err) => err);

    expect(error).toBeInstanceOf(SessionError);
    expect((error as Error).message).toMatch(/Session not found: sess-missing/);
    expect(harness.session.getSessionId()).toBe(created.sessionId);
    expect(harness.store.state.activeSessionId).toBe(created.sessionId);
  });

  it("lists sessions with the project cwd filter", async () => {
    const harness = await startHarness("default");

    const page = await harness.session.list({ cwd: harness.project });

    expect(harness.requests()).toContain("session/list");
    expect(page.nextCursor).toBeNull();
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]?.sessionId).toBe("sess-canned-1");
    expect(page.sessions[0]?.title).toBe("Fake canned session");
    expect(page.sessions[0]?.cwd).toBe(realpathSync(harness.project));
    expect(page.sessions[0]?.updatedAt).toBe(
      Date.parse("2026-11-23T00:00:00.000Z"),
    );
    expect(harness.session.sessions).toEqual(page.sessions);
  });

  it("closes the session and disconnects on shutdown", async () => {
    const harness = await startHarness("default");
    await harness.session.newSession(harness.project);

    await harness.session.shutdown();

    expect(harness.requests()).toContain("session/close");
    expect(harness.client.status).toBe("closed");
    expect(harness.store.state.activeSessionId).toBeNull();
    expect(harness.events().some((event) => event.event === "session_close")).toBe(
      true,
    );
  });

  it("treats a -32602 on session/close as idempotent success", async () => {
    // forget-session makes the fake answer SessionNotFoundError (-32602) for a
    // live id, exactly what vibe-acp 3.1.2 does for a session it forgot
    // (agent.py:1006-1012). close() must resolve and clear the local session.
    const harness = await startHarness("forget-session");
    await harness.session.newSession(harness.project);

    await expect(harness.session.close()).resolves.toBeUndefined();

    expect(harness.requests()).toContain("session/close");
    expect(harness.session.active).toBeNull();
    expect(harness.store.state.activeSessionId).toBeNull();
    // The agent rejected the close, so it never recorded a session_close event.
    expect(harness.events().some((event) => event.event === "session_close")).toBe(
      false,
    );
  });
});
