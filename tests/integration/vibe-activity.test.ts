/**
 * Facade integration for the activity stream (plan 20261125-vibe-live-activity,
 * w3-core-activity) over the real process manager, ACP transport, session
 * manager and permissions against tests/fake-agent/fake-agent.mjs.
 *
 * Failure modes covered: lifecycle order drift on the real wire; thought text
 * crossing the core boundary; late updates after cancel reopening the emitter;
 * permission outcomes missing their request metadata; connection loss not
 * producing failed+process_exited; orphaned processes.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isAppError } from "../../src/core/errors.js";
import { NULL_LOGGER } from "../../src/logging/index.js";
import { _isProcessAlive } from "../../src/process/index.js";
import {
  createVibeAgent,
  type ActivityEvent,
  type VibeAgent,
  type VibeCoreOptions,
} from "../../src/vibe/index.js";

const TMP_ROOT = "/tmp/opencode";
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");
const THOUGHT_TEXT = "Thinking about the fake request.";

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

interface AgentFixture {
  readonly agent: VibeAgent;
  readonly project: string;
  readonly eventsPath: string;
  readonly logPath: string;
  readonly activity: ActivityEvent[];
}

const projects: string[] = [];
const agents: VibeAgent[] = [];

function makeProject(prefix: string): string {
  const project = mkdtempSync(join(TMP_ROOT, prefix));
  projects.push(project);
  writeFileSync(join(project, "hello.txt"), "hello from the facade project\n");
  return project;
}

async function startAgent(
  scenario: string,
  overrides: Partial<VibeCoreOptions> = {},
): Promise<AgentFixture> {
  const project = makeProject(`vibe-activity-int-${scenario.replace(/[^a-z-]/g, "-")}-`);
  const eventsPath = join(project, ".fake-events.jsonl");
  const logPath = join(project, ".fake-requests.jsonl");
  const activity: ActivityEvent[] = [];
  const agent = await createVibeAgent({
    projectDir: project,
    executablePath: process.execPath,
    args: [FAKE_AGENT, "--scenario", scenario],
    env: {
      FAKE_AGENT_EVENTS: eventsPath,
      FAKE_AGENT_LOG: logPath,
      FAKE_AGENT_LOG_RESET: "1",
    },
    clientInfo: { name: "vibe-activity-integration", version: "0.0.0" },
    logger: NULL_LOGGER,
    onActivity: (event) => activity.push(event),
    ...overrides,
  });
  agents.push(agent);
  return { agent, project, eventsPath, logPath, activity };
}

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

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function expectReaped(fixture: AgentFixture): Promise<void> {
  const pid = fixture.agent.pid;
  await fixture.agent.dispose();
  expect(fixture.agent.processManager.liveCount).toBe(0);
  expect(_isProcessAlive(pid)).toBe(false);
}

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try {
      await agent.dispose();
    } catch {
      // Each test asserts its own teardown; cleanup continues regardless.
    }
  }
  for (const project of projects.splice(0)) {
    rmSync(project, { recursive: true, force: true });
  }
});

describe("core activity stream against the fake agent", () => {
  it("streams the normalized sequence for a full turn without thought text", async () => {
    const fixture = await startAgent("stream");
    const types = (): string[] => fixture.activity.map((event) => event.type);

    const handle = await fixture.agent.createSession();
    const result = await fixture.agent.runTask("stream please");
    expect(result.stopReason).toBe("end_turn");
    await waitFor(
      () => types().includes("completed"),
      5_000,
      "the completed terminal event",
    );

    expect(types().slice(0, 5)).toEqual([
      "invocation_started",
      "process_started",
      "acp_initialized",
      "session_created",
      "prompt_submitted",
    ]);
    for (const expected of [
      "assistant_chunk",
      "reasoning_activity",
      "tool_started",
      "tool_updated",
      "tool_completed",
      "plan_updated",
      "assistant_completed",
      "completed",
    ]) {
      expect(types()).toContain(expected);
    }

    // No event may carry the thought text (DoD 16) anywhere in its payload.
    expect(JSON.stringify(fixture.activity)).not.toContain(THOUGHT_TEXT);
    expect(fixture.activity.filter((event) => event.type === "reasoning_activity")).toEqual([
      expect.objectContaining({ active: true }),
      expect.objectContaining({ active: false }),
    ]);

    for (const event of fixture.activity) {
      expect(event.invocationId).toBe(fixture.agent.invocationId);
      expect(event.at).toBeGreaterThan(0);
    }

    const started = fixture.activity.find((event) => event.type === "tool_started");
    expect(started).toMatchObject({
      toolCallId: "tc-stream-1",
      title: "Edit src/hello.ts",
      kind: "edit",
      status: "in_progress",
    });
    const diffUpdate = fixture.activity.find(
      (event) => event.type === "tool_updated" && event.diff !== undefined,
    );
    expect(diffUpdate).toMatchObject({
      status: "completed",
      path: join(handle.cwd, "src", "hello.ts"),
      diff: {
        oldText: "const value = 1;\n",
        newText: "const value = 2;\n",
        added: 1,
        removed: 1,
      },
    });
    const plan = fixture.activity.find((event) => event.type === "plan_updated");
    expect(plan).toMatchObject({
      entries: [
        { content: "Inspect the project", status: "completed", priority: "high" },
        { content: "Apply the edit", status: "in_progress", priority: "medium" },
        { content: "Run tests", status: "pending", priority: "low" },
      ],
    });
    const completed = fixture.activity.find((event) => event.type === "assistant_completed");
    expect(completed).toMatchObject({ text: "Hello from the fake agent. Done." });

    // The terminal event is last, after the final text flush.
    expect(types().at(-1)).toBe("completed");
    const assistantIndex = types().lastIndexOf("assistant_completed");
    expect(assistantIndex).toBeGreaterThan(-1);
    expect(assistantIndex).toBeLessThan(types().lastIndexOf("completed"));

    // Cross-check the agent really streamed this turn.
    const methods = readJsonl<{ method: string }>(fixture.logPath).map((entry) => entry.method);
    expect(methods).toContain("session/new");
    expect(methods).toContain("session/prompt");

    await expectReaped(fixture);
    expect(fixture.activity.at(-1)).toMatchObject({ type: "process_exited", intentional: true });
  });

  it("emits cancelled immediately and drops the agent's late updates", async () => {
    const fixture = await startAgent("cancel,late-updates");
    const types = (): string[] => fixture.activity.map((event) => event.type);

    await fixture.agent.createSession();
    const pending = fixture.agent.runTask("run something long");
    await waitFor(
      () => types().includes("assistant_chunk"),
      5_000,
      "the first streamed chunk",
    );

    fixture.agent.cancel();
    // cancelTurn closes the turn synchronously.
    expect(types()).toContain("cancelled");
    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });

    // The fake agent records that it sent late updates after observing cancel.
    await waitFor(
      () =>
        readJsonl<FakeEvent>(fixture.eventsPath).some(
          (entry) => entry.event === "late_updates_sent",
        ),
      5_000,
      "the fake agent's late_updates_sent record",
    );
    expect(types().filter((type) => type === "cancelled")).toHaveLength(1);
    expect(types().at(-1)).toBe("cancelled");
    const serialized = JSON.stringify(fixture.activity);
    expect(serialized).not.toContain("late 1");
    expect(serialized).not.toContain("late 2");

    await expectReaped(fixture);
    expect(types().at(-1)).toBe("process_exited");
  });

  it("reports permission requests and approvals with request metadata", async () => {
    const fixture = await startAgent("permission", {
      permissionHandler: async () => ({ kind: "allow_once" }),
    });

    await fixture.agent.createSession();
    const result = await fixture.agent.runTask("run the permission scenario");
    expect(result.stopReason).toBe("end_turn");

    const requested = fixture.activity.find((event) => event.type === "permission_requested");
    expect(requested).toMatchObject({
      requestId: expect.stringMatching(/^perm-/),
      toolCallId: "tc-perm-1",
      title: "Execute: rm -rf build",
      kind: "execute",
    });
    const approved = fixture.activity.find((event) => event.type === "permission_approved");
    expect(approved).toMatchObject({
      requestId: (requested as { requestId?: string } | undefined)?.requestId,
      toolCallId: "tc-perm-1",
    });
    expect(fixture.activity.some((event) => event.type === "permission_rejected")).toBe(false);

    await expectReaped(fixture);
  });

  it("marks a connection loss as failed then an unintentional process exit", async () => {
    const fixture = await startAgent("conn-loss");
    await fixture.agent.createSession();

    const error: unknown = await fixture.agent
      .runTask("lose the connection")
      .catch((reason: unknown) => reason);
    expect(isAppError(error)).toBe(true);
    if (!isAppError(error)) throw new Error("expected an AppError");
    expect(error.code).toBe("connection-closed");

    const types = fixture.activity.map((event) => event.type);
    expect(types).toContain("failed");
    const failed = fixture.activity.find((event) => event.type === "failed");
    expect(failed).toMatchObject({ type: "failed", message: expect.any(String) });

    await expectReaped(fixture);
    const exited = fixture.activity.at(-1);
    expect(exited).toMatchObject({
      type: "process_exited",
      code: 0,
      signal: null,
      intentional: false,
    });
  });

  it("does not emit activity when no onActivity sink is provided", async () => {
    const project = makeProject("vibe-activity-int-no-sink-");
    const agent = await createVibeAgent({
      projectDir: project,
      executablePath: process.execPath,
      args: [FAKE_AGENT, "--scenario", "default"],
      logger: NULL_LOGGER,
    });
    agents.push(agent);
    expect(agent.invocationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    await agent.createSession();
    const result = await agent.runTask("hello");
    expect(result.stopReason).toBe("end_turn");
    await agent.dispose();
    expect(agent.processManager.liveCount).toBe(0);
  });
});
