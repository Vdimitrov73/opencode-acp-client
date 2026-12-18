/**
 * Integration tests: prompt inactivity timeout against the fake agent.
 *
 * Regression suite for the fixed-120 s wall-clock prompt timeout: a prompt
 * that keeps emitting updates must survive far beyond the fixed request
 * timeout, while a genuinely stalled prompt fails after the configured
 * inactivity window, is cancelled agent-side, and leaves the session
 * usable. Timeouts are scaled down (hundreds of ms) instead of waiting real
 * minutes; the fake agent scenarios are `prompt-slow-stream` (6 chunks at
 * 150 ms intervals) and `prompt-stall` (silence until cancelled, then late
 * chunks plus a late response and marker).
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PromptIdleTimeoutError } from "../../src/core/errors.js";
import type { ViewState } from "../../src/core/state.js";
import { ProcessManager, type ManagedProcessHandle } from "../../src/process/index.js";
import { AcpClient } from "../../src/acp/index.js";
import { createStateStore, type StateStore } from "../../src/state/index.js";
import { SessionManager } from "../../src/session/index.js";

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
  cleanup(): Promise<void>;
}

interface HarnessOptions {
  readonly requestTimeoutMs: number;
  readonly promptIdleTimeoutMs: number;
}

const harnesses: Harness[] = [];

async function startHarness(
  scenario: string,
  options: HarnessOptions,
): Promise<Harness> {
  const project = mkdtempSync(join(TMP_ROOT, "prompt-idle-int-"));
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
    },
    label: "fake-agent",
  });

  const client = new AcpClient({
    process: handle,
    clientInfo: { name: "vibe-acp-client-test", version: "0.0.0" },
    projectRoot: project,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  await client.start();
  const store = createStateStore({ projectDir: project });
  const session = new SessionManager({
    client,
    store,
    cancelTimeoutMs: 2_000,
    promptIdleTimeoutMs: options.promptIdleTimeoutMs,
  });

  const harness: Harness = {
    project,
    handle,
    manager,
    client,
    store,
    session,
    events: () => readJsonl<FakeEvent>(eventsPath),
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
    await new Promise((resolve) => setTimeout(resolve, 10));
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

describe("prompt inactivity timeout (fake agent)", () => {
  it("completes a ~900 ms streaming prompt under a 500 ms fixed request timeout", async () => {
    const harness = await startHarness("prompt-slow-stream", {
      // Both bounds keep useful margins: the initialize handshake and
      // session/new finish far below 500 ms, while the ~900 ms streamed
      // prompt outlives the fixed timeout - only activity-reset idle timing
      // (1 s window, 150 ms gaps) can complete it. Production timeout defaults
      // are untouched.
      requestTimeoutMs: 500,
      promptIdleTimeoutMs: 1_000,
    });
    await harness.session.newSession(harness.project);

    const result = await harness.session.prompt("stream slowly");

    expect(result.stopReason).toBe("end_turn");
    // 6 chunks * 150 ms outlives the fixed 500 ms timeout; only
    // activity-reset idle timing can complete this turn.
    expect(result.durationMs).toBeGreaterThan(500);
    expect(textSegments(harness.store.state).join(" ")).toContain("slow chunk 5");
    expect(harness.events().some((event) => event.event === "slow_stream_done")).toBe(true);
  });

  it("times out a stalled prompt on inactivity, cancels agent-side, drops late updates, and stays usable", async () => {
    const harness = await startHarness("prompt-stall", {
      requestTimeoutMs: 10_000,
      promptIdleTimeoutMs: 400,
    });
    const observedText: string[] = [];
    const unsubscribe = harness.client.onUpdate((event) => {
      const update = event.update;
      if (update.sessionUpdate !== "agent_message_chunk") return;
      if (update.content.type === "text") observedText.push(update.content.text);
    });
    try {
      await harness.session.newSession(harness.project);

      await expect(harness.session.prompt("stall please")).rejects.toBeInstanceOf(
        PromptIdleTimeoutError,
      );

      // The timeout reached the agent as session/cancel (not just a local
      // rejection): the fake agent records both events.
      await waitFor(
        () => harness.events().some((event) => event.event === "session_cancel"),
        3_000,
      );
      await waitFor(
        () => harness.events().some((event) => event.event === "stall_cancelled"),
        3_000,
      );
      await waitFor(
        () => harness.events().some((event) => event.event === "stall_late_sent"),
        3_000,
      );
      // The marker notification is queued behind the late prompt response:
      // observing it at the client also proves the late response was processed.
      await waitFor(
        () => harness.events().some((event) => event.event === "stall_response_marker_sent"),
        3_000,
      );
      await waitFor(() => observedText.join("").includes("STALL-RESPONSE-MARKER"), 3_000);

      const textAfterTimeout = textSegments(harness.store.state).join(" ");
      expect(textAfterTimeout).toContain("stall first chunk");
      expect(textAfterTimeout).not.toContain("LATE-AFTER-CANCEL");
      expect(textAfterTimeout).not.toContain("LATE2-AFTER-CANCEL");
      expect(textAfterTimeout).not.toContain("STALL-RESPONSE-MARKER");

      // No orphaned request: the same session answers a fresh prompt.
      const second = await harness.session.prompt("again");
      expect(second.stopReason).toBe("end_turn");
      expect(textSegments(harness.store.state).join(" ")).toContain("second turn ok");
      expect(harness.events().some((event) => event.event === "stall_second_turn")).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});
