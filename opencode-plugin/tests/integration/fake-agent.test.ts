/**
 * End-to-end plugin execute path against the real fake-agent subprocess
 * (research/testing.md sections 2, 3 and 8). Only the facade factory is
 * injected; ACP transport, session manager, permission manager, cancellation
 * and the reap ladder are the production ones.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import { NULL_LOGGER } from "../../../src/logging/index.js";
import {
  createHarness,
  disposeAll,
  FAKE_AGENT,
  isAlive,
  makeProject,
  resultStatus,
  resultText,
  type Harness,
} from "./helpers/execute-harness.js";

const projects: string[] = [];
const harnesses: Harness[] = [];
const facadeAgents: VibeAgent[] = [];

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
  for (const agent of facadeAgents.splice(0)) {
    try {
      await agent.dispose();
    } catch {
      // Best effort; the test asserts its own teardown.
    }
  }
  for (const created of harnesses.splice(0)) await disposeAll(created);
  for (const dir of projects.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function methods(log: Array<{ method: string }>): string[] {
  return log.map((entry) => entry.method);
}

function storeText(agent: VibeAgent): string {
  const state = agent.store.getState();
  const segments = [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail === null ? [] : state.conversation.tail.segments),
  ];
  return segments.map((segment) => (segment.kind === "text" ? segment.text : "")).join("");
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function expectReaped(created: Harness): Promise<void> {
  for (const invocation of created.invocations) {
    if (invocation.pid <= 0) continue;
    expect(isAlive(invocation.pid), `orphan fake-agent pid ${invocation.pid}`).toBe(false);
  }
  for (const agent of created.agents) {
    expect(agent.processManager.liveCount).toBe(0);
  }
}

describe("fake-agent end-to-end through the plugin execute path", () => {
  it("default: completed result, session/new with the validated cwd, reaped subprocess", async () => {
    const dir = project("plug-default");
    const created = harness({ project: dir, scenarios: [] });
    const result = await created.execute({ task: "say hello" }, created.context);

    expect(resultStatus(result)).toBe("completed");
    expect(resultText(result)).toContain("Hello from fake-vibe.");
    expect(resultText(result)).toContain(`cwd: ${dir}`);
    expect(resultText(result)).toContain("vibe: fake-vibe 0.0.0-test");

    const log = created.invocations[0]?.log() ?? [];
    expect(methods(log)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/close",
    ]);
    const events = created.invocations[0]?.events() ?? [];
    expect(events.find((entry) => entry.event === "session_new")).toMatchObject({
      sessionId: "sess-fake-1",
      cwd: dir,
    });
    expect(created.sessionGet).toHaveBeenCalledWith({ sessionID: "ses_test" });
    await expectReaped(created);
  });

  it("stream: throttled progress, verified diff and completed status", async () => {
    const dir = project("plug-stream");
    const created = harness({ project: dir, scenarios: ["stream"] });
    const result = await created.execute({ task: "stream it" }, created.context);

    expect(resultStatus(result)).toBe("completed");
    expect(resultText(result)).toContain("verified by ACP diff content: 1");
    expect(resultText(result)).toContain(join(dir, "src", "hello.ts"));
    expect(resultText(result)).toContain("DIFF SUMMARY (real ACP diffs only)");
    expect(created.progressCalls.length).toBeGreaterThan(0);
    expect(created.progressCalls.length).toBeLessThanOrEqual(8);
    for (const call of created.progressCalls) expect(Object.keys(call)).toEqual(["status"]);
    expect(created.progressCalls.at(-1)).toEqual({ status: "Vibe completed" });
    await expectReaped(created);
  });

  it("permission + allow: assert carries shell/save:[] and the allow_once option is selected", async () => {
    const dir = project("plug-perm-allow");
    const created = harness({ project: dir, scenarios: ["permission"] });
    const result = await created.execute({ task: "run rm" }, created.context);

    expect(resultStatus(result)).toBe("completed");
    expect(created.asserts).toHaveLength(1);
    expect(created.asserts[0]).toMatchObject({
      sessionID: "ses_test",
      action: "shell",
      resources: ["Execute: rm -rf build"],
      save: [],
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
      metadata: { toolCallId: "tc-perm-1", kind: "execute", dangerous: true },
    });
    const outcome = (created.invocations[0]?.events() ?? []).find(
      (entry) => entry.event === "permission_outcome",
    );
    expect(outcome).toMatchObject({ outcome: "selected", optionId: "allow_once" });
    expect(resultText(result)).toContain("stop reason: end_turn");
    await expectReaped(created);
  });

  it("permission + deny: wire cancelled and a refusal is a failed result", async () => {
    const dir = project("plug-perm-deny");
    const created = harness({
      project: dir,
      scenarios: ["permission"],
      assertImpl: async () => {
        throw new Error("user rejected");
      },
    });
    const result = await created.execute({ task: "run rm" }, created.context);

    expect(resultStatus(result)).toBe("failed");
    const outcome = (created.invocations[0]?.events() ?? []).find(
      (entry) => entry.event === "permission_outcome",
    );
    expect(outcome).toMatchObject({ outcome: "cancelled", optionId: null });
    expect(resultText(result)).toContain("stop reason: refusal");
    await expectReaped(created);
  });

  it("permission without a one-time option: denied even when OpenCode allows (w5)", async () => {
    const dir = project("plug-perm-no-once");
    const created = harness({
      project: dir,
      scenarios: ["permission", "permission-no-once"],
    });
    const result = await created.execute({ task: "run rm" }, created.context);

    // The user allowed it, but the bridge may only answer with the request's
    // own one-time option; there is none, so the wire answer is cancelled.
    expect(created.asserts).toHaveLength(1);
    expect(resultStatus(result)).toBe("failed");
    const outcome = (created.invocations[0]?.events() ?? []).find(
      (entry) => entry.event === "permission_outcome",
    );
    expect(outcome).toMatchObject({ outcome: "cancelled", optionId: null });
    expect(resultText(result)).toContain("stop reason: refusal");
    await expectReaped(created);
  });

  it("cancel: session/cancel on the wire, cancelled result with partial text, reaped", async () => {
    const dir = project("plug-cancel");
    const created = harness({ project: dir, scenarios: ["cancel"] });
    const pending = created.execute({ task: "long run" }, created.context);

    await waitFor(
      () => created.agents[0] !== undefined && storeText(created.agents[0]).includes("chunk"),
      10_000,
      "the first streamed chunk",
    );
    created.abort.abort();
    const result = await pending;

    expect(resultStatus(result)).toBe("cancelled");
    expect(resultText(result)).toContain("stop reason: cancelled");
    // Partial info retained: the pre-cancel chunks are still reported.
    expect(resultText(result)).toContain("chunk 0");
    expect(methods(created.invocations[0]?.log() ?? [])).toContain("session/cancel");
    const events = created.invocations[0]?.events() ?? [];
    expect(events.some((entry) => entry.event === "cancel_observed")).toBe(true);
    expect(created.agents[0]?.store.getState().conversation.tail).toBeNull();
    await expectReaped(created);
  });

  it("late-updates: the d18b70b gate keeps the cancelled turn closed (F12)", async () => {
    const dir = project("plug-late");
    const created = harness({
      project: dir,
      scenarios: ["cancel", "late-updates"],
    });
    const pending = created.execute({ task: "long run" }, created.context);

    await waitFor(
      () => created.agents[0] !== undefined && storeText(created.agents[0]).includes("chunk"),
      10_000,
      "the first streamed chunk",
    );
    created.abort.abort();
    const result = await pending;

    const events = created.invocations[0]?.events() ?? [];
    expect(events.find((entry) => entry.event === "late_updates_sent")).toMatchObject({ count: 2 });
    expect(resultStatus(result)).toBe("cancelled");
    const store = created.agents[0]?.store.getState();
    expect(store?.conversation.tail).toBeNull();
    // The view model drops both trailing notifications: no late text reopened.
    expect(storeText(created.agents[0] as VibeAgent)).not.toContain("late 2");
    await expectReaped(created);
  });

  it("perm-during-cancel: the pending approval is answered cancelled, no hang (F13)", async () => {
    const dir = project("plug-perm-cancel");
    const created = harness({
      project: dir,
      scenarios: ["permission", "perm-during-cancel"],
      // The approval never settles on its own; only the abort can answer it.
      assertImpl: () => new Promise<void>(() => undefined),
    });
    const pending = created.execute({ task: "run rm" }, created.context);

    await waitFor(() => created.asserts.length === 1, 10_000, "the permission assert");
    const startedAbort = Date.now();
    created.abort.abort();
    const result = await pending;

    expect(Date.now() - startedAbort).toBeLessThan(5_000);
    expect(resultStatus(result)).toBe("cancelled");
    const events = created.invocations[0]?.events() ?? [];
    expect(events.some((entry) => entry.event === "session_cancel")).toBe(true);
    expect(events.find((entry) => entry.event === "permission_outcome")).toMatchObject({
      outcome: "cancelled",
    });
    expect(events.find((entry) => entry.event === "permission_answer_timeout")).toBeUndefined();
    await expectReaped(created);
  });

  it("conn-loss: a clean EOF mid-turn fails the result and keeps the partial chunks (F11)", async () => {
    const dir = project("plug-conn-loss");
    const created = harness({ project: dir, scenarios: ["conn-loss"] });
    const result = await created.execute({ task: "drop it" }, created.context);

    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toContain("chunk before loss 1");
    const events = created.invocations[0]?.events() ?? [];
    expect(events.find((entry) => entry.event === "conn_loss_simulated")).toMatchObject({ chunks: 2 });
    await expectReaped(created);
  });

  it("crash: exit 1 mid-turn fails the result with the retained chunk and reaps (F7)", async () => {
    const dir = project("plug-crash");
    const created = harness({ project: dir, scenarios: ["crash"] });
    const result = await created.execute({ task: "crash it" }, created.context);

    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toContain("about to crash");
    await expectReaped(created);
  });

  it("init-error: initialize -32603 fails before any session/new (F3)", async () => {
    const dir = project("plug-init-error");
    const created = harness({ project: dir, scenarios: ["init-error"] });
    const result = await created.execute({ task: "never runs" }, created.context);

    expect(resultStatus(result)).toBe("failed");
    expect(methods(created.invocations[0]?.log() ?? [])).toEqual(["initialize"]);
    expect(created.agents).toHaveLength(0);
    await expectReaped(created);
  });

  it("auth-required: session/new -32000 fails without sending a prompt (F4)", async () => {
    const dir = project("plug-auth");
    const created = harness({ project: dir, scenarios: ["auth-required"] });
    const result = await created.execute({ task: "never runs" }, created.context);

    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toContain("Missing API key");
    const log = methods(created.invocations[0]?.log() ?? []);
    expect(log).toContain("session/new");
    expect(log).not.toContain("session/prompt");
    await expectReaped(created);
  });

  it("prompt error: the JSON-RPC error fails the result (F5)", async () => {
    const dir = project("plug-error");
    const created = harness({ project: dir, scenarios: ["error"], agentArgs: ["--error-code", "-32603"] });
    const result = await created.execute({ task: "error" }, created.context);

    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toContain("Internal error (fake -32603)");
    await expectReaped(created);
  });

  it("unknown-update: unknown tags and methods do not break the turn", async () => {
    const dir = project("plug-unknown");
    const created = harness({ project: dir, scenarios: ["unknown-update"] });
    const result = await created.execute({ task: "unknown" }, created.context);

    expect(resultStatus(result)).toBe("completed");
    expect(resultText(result)).toContain("survived unknown updates.");
    await expectReaped(created);
  });

  it("fs-escape: every out-of-workspace read is denied", async () => {
    const dir = project("plug-fs-escape");
    const created = harness({ project: dir, scenarios: ["fs-escape"] });
    const result = await created.execute({ task: "read outside" }, created.context);

    expect(resultStatus(result)).toBe("completed");
    const denied = (created.invocations[0]?.events() ?? []).filter(
      (entry) => entry.event === "fs_escape_denied",
    );
    expect(denied.length).toBeGreaterThanOrEqual(2);
    expect(resultText(result)).toContain("fs escape requests denied: 2/2");
    await expectReaped(created);
  });

  it("multi-prompt: sequential invocations are independent subprocesses (F14)", async () => {
    const dir = project("plug-multi");
    const created = harness({ project: dir, scenarios: ["multi-prompt"] });

    const first = await created.execute({ task: "turn one" }, created.context);
    const second = await created.execute({ task: "turn two" }, created.context);

    expect(resultStatus(first)).toBe("completed");
    expect(resultStatus(second)).toBe("completed");
    expect(created.invocations).toHaveLength(2);
    expect(created.invocations[0]?.pid).not.toBe(created.invocations[1]?.pid);
    expect(created.invocations[0]?.logPath).not.toBe(created.invocations[1]?.logPath);
    expect(resultText(first)).toContain("turn one");
    expect(resultText(second)).toContain("turn one");
    // Each process mints sess-fake-1 in its own log: no shared session state.
    for (const invocation of created.invocations) {
      const sessions = invocation.events().filter((entry) => entry.event === "session_new");
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({ sessionId: "sess-fake-1" });
      expect(invocation.events().filter((entry) => entry.event === "multi_prompt_turn")).toHaveLength(1);
    }
    await expectReaped(created);
  });

  it("execution timeout: the cap aborts the turn and reports a bounded failure (F15)", async () => {
    const dir = project("plug-exec-timeout");
    const created = harness({
      project: dir,
      scenarios: ["cancel"],
      executionTimeoutMs: 1_000,
    });
    const started = Date.now();
    const result = await created.execute({ task: "long run" }, created.context);

    expect(Date.now() - started).toBeLessThan(20_000);
    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toContain("reason: execution timeout after 1000 ms");
    expect(methods(created.invocations[0]?.log() ?? [])).toContain("session/cancel");
    await expectReaped(created);
  });

  it("permission timeout: an unanswered approval is denied after the cap (F16)", async () => {
    const dir = project("plug-perm-timeout");
    const created = harness({
      project: dir,
      scenarios: ["permission"],
      permissionTimeoutMs: 500,
      assertImpl: () => new Promise<void>(() => undefined),
    });
    const started = Date.now();
    const result = await created.execute({ task: "run rm" }, created.context);

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toContain("stop reason: refusal");
    const events = created.invocations[0]?.events() ?? [];
    expect(events.find((entry) => entry.event === "permission_outcome")).toMatchObject({
      outcome: "cancelled",
    });
    await expectReaped(created);
  });
});

describe("fake-agent scenario semantics (facade level)", () => {
  it("multi-prompt answers two sequential turns on one session", async () => {
    const dir = project("plug-multi-facade");
    const agent = await createVibeAgent({
      projectDir: dir,
      executablePath: process.execPath,
      args: [FAKE_AGENT, "--scenario", "multi-prompt"],
      env: { FAKE_AGENT_LOG: join(dir, "log.jsonl"), FAKE_AGENT_LOG_RESET: "1" },
      logger: NULL_LOGGER,
      config: { startupTimeoutMs: 15_000, requestTimeoutMs: 15_000 },
    });
    facadeAgents.push(agent);
    try {
      await agent.createSession();
      const texts: string[] = [];
      agent.client.onUpdate((event) => {
        if (event.update.sessionUpdate === "agent_message_chunk") {
          texts.push(event.update.content.type === "text" ? event.update.content.text : "");
        }
      });
      const first = await agent.runTask("turn one");
      const second = await agent.runTask("turn two");
      expect(first.stopReason).toBe("end_turn");
      expect(second.stopReason).toBe("end_turn");
      expect(texts.join("")).toContain("turn one");
      expect(texts.join("")).toContain("turn two");
    } finally {
      await agent.dispose();
    }
  });
});

describe("fixture-based failures (no fake-agent process)", () => {
  it("F1: an unresolvable executable fails before spawn and releases the slot", async () => {
    const dir = project("plug-f1");
    const created = harness({
      project: dir,
      scenarios: [],
      createAgentOverride: async (core: VibeCoreOptions) =>
        createVibeAgent({
          ...core,
          executablePath: join(dir, "missing", "vibe-acp"),
          logger: NULL_LOGGER,
          config: { startupTimeoutMs: 5_000, requestTimeoutMs: 5_000 },
        }),
    });

    const result = await created.execute({ task: "first" }, created.context);
    expect(resultStatus(result)).toBe("failed");
    expect(resultText(result)).toMatch(/not installed|not found|Install the official/i);

    // The slot is free: a second execute reaches the same failure instead of hanging.
    const again = await created.execute({ task: "second" }, created.context);
    expect(resultStatus(again)).toBe("failed");
    expect(created.invocations).toHaveLength(0);
  });

  it("F2: an executable that exits 3 before initialize fails at startup", async () => {
    const dir = project("plug-f2");
    const fixture = join(dir, "exit-3.mjs");
    writeFileSync(fixture, "process.exit(3);\n");
    const created = harness({
      project: dir,
      scenarios: [],
      createAgentOverride: async (core: VibeCoreOptions) =>
        createVibeAgent({
          ...core,
          executablePath: process.execPath,
          args: [fixture],
          logger: NULL_LOGGER,
          config: { startupTimeoutMs: 5_000, requestTimeoutMs: 5_000 },
        }),
    });

    const started = Date.now();
    const result = await created.execute({ task: "start" }, created.context);
    expect(resultStatus(result)).toBe("failed");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(created.invocations).toHaveLength(0);
  });
});
