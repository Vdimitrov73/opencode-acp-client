/**
 * Headless integration tests for the reusable core facade (plan
 * 20261124-opencode-vibe-plugin, w3-core-extraction).
 *
 * Every test drives `createVibeAgent` directly against
 * `tests/fake-agent/fake-agent.mjs` through the real process manager, ACP
 * transport and session manager, with NO TUI import: createSession -> runTask ->
 * cancel -> dispose. Covered failure modes: permission allow/deny mapping, the
 * d18b70b turn-closed gate after cancel, connection loss (the existing `crash`
 * scenario), an already-aborted signal, and orphan-free teardown.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isAppError } from "../../src/core/errors.js";
import type { ViewState } from "../../src/core/state.js";
import { NULL_LOGGER } from "../../src/logging/index.js";
import { _isProcessAlive } from "../../src/process/index.js";
import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "../../src/vibe/index.js";

const TMP_ROOT = tmpdir();
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

interface AgentFixture {
  readonly agent: VibeAgent;
  readonly project: string;
  readonly eventsPath: string;
  readonly logPath: string;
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
  const project = makeProject(`vibe-int-${scenario}-`);
  const eventsPath = join(project, ".fake-events.jsonl");
  const logPath = join(project, ".fake-requests.jsonl");
  const agent = await createVibeAgent({
    projectDir: project,
    executablePath: process.execPath,
    args: [FAKE_AGENT, "--scenario", scenario],
    env: {
      FAKE_AGENT_EVENTS: eventsPath,
      FAKE_AGENT_LOG: logPath,
      FAKE_AGENT_LOG_RESET: "1",
    },
    clientInfo: { name: "vibe-integration", version: "0.0.0" },
    logger: NULL_LOGGER,
    ...overrides,
  });
  agents.push(agent);
  return { agent, project, eventsPath, logPath };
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

function textOf(state: ViewState): string {
  const segments = [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail === null ? [] : state.conversation.tail.segments),
  ];
  return segments
    .map((segment) => (segment.kind === "text" ? segment.text : ""))
    .join("");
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
  expect(fixture.agent.client.status).toBe("closed");
  expect(fixture.agent.store.getState().connection.status).toBe("closed");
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

describe("core facade against the fake agent", () => {
  it("reports the real package version in default initialize clientInfo", async () => {
    const project = makeProject("vibe-int-clientinfo-");
    const logPath = join(project, ".fake-requests.jsonl");
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    ) as { readonly version: string };
    const agent = await createVibeAgent({
      projectDir: project,
      executablePath: process.execPath,
      args: [FAKE_AGENT, "--scenario", "default"],
      env: { FAKE_AGENT_LOG: logPath, FAKE_AGENT_LOG_RESET: "1" },
      logger: NULL_LOGGER,
    });
    agents.push(agent);
    const initialize = readJsonl<{
      readonly method: string;
      readonly clientInfo?: { readonly name?: string; readonly version?: string };
    }>(logPath).find((entry) => entry.method === "initialize");
    expect(initialize?.clientInfo?.name).toBe("vibe-acp-client");
    expect(initialize?.clientInfo?.version).toBe(manifest.version);
    expect(initialize?.clientInfo?.version).not.toBe("0.0.0");
    await expectReaped({ agent, project, eventsPath: "", logPath });
  });

  it("runs createSession -> runTask with an allow_once permission -> dispose", async () => {
    const decisions: string[] = [];
    const fixture = await startAgent("permission", {
      permissionHandler: async (request) => {
        decisions.push(request.id);
        return { kind: "allow_once" };
      },
    });

    const handle = await fixture.agent.createSession();
    expect(handle.cwd).toBe(fixture.project);

    const result = await fixture.agent.runTask("run the permission scenario");
    expect(result.stopReason).toBe("end_turn");
    expect(decisions).toHaveLength(1);

    const outcomes = readJsonl<FakeEvent>(fixture.eventsPath).filter(
      (entry) => entry.event === "permission_outcome",
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ outcome: "selected", optionId: "allow_once" });
    expect(fixture.agent.permissions.pendingCount).toBe(0);

    await expectReaped(fixture);
  });

  it("answers cancelled when the permission handler denies", async () => {
    const fixture = await startAgent("permission", {
      permissionHandler: async () => ({ kind: "deny" }),
    });

    await fixture.agent.createSession();
    const result = await fixture.agent.runTask("deny this tool call");
    expect(result.stopReason).toBe("refusal");

    const outcomes = readJsonl<FakeEvent>(fixture.eventsPath).filter(
      (entry) => entry.event === "permission_outcome",
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ outcome: "cancelled", optionId: null });

    await expectReaped(fixture);
  });

  it("cancels the turn, keeps the store idle and drops late updates (d18b70b gate)", async () => {
    const fixture = await startAgent("cancel");
    const handle = await fixture.agent.createSession();

    const pending = fixture.agent.runTask("run something long");
    await waitFor(
      () => textOf(fixture.agent.store.getState()).includes("chunk"),
      5_000,
      "the first streamed chunk",
    );

    fixture.agent.cancel();
    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });

    const cancelled = fixture.agent.store.getState();
    expect(cancelled.conversation.tail).toBeNull();
    expect(cancelled.lastStopReason).toBe("cancelled");

    // A trailing agent update after cancel must not reopen the finalized turn.
    fixture.agent.store.applyUpdate(handle.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "late trailing text" },
      messageId: "msg-late-1",
    });
    const after = fixture.agent.store.getState();
    expect(after.conversation.tail).toBeNull();
    expect(textOf(after)).not.toContain("late trailing text");

    await expectReaped(fixture);
  });

  it("rejects the task, fails the connection and still reaps after a crash", async () => {
    const fixture = await startAgent("crash");
    await fixture.agent.createSession();
    const pid = fixture.agent.pid;

    const error: unknown = await fixture.agent
      .runTask("crash please")
      .catch((reason: unknown) => reason);
    expect(isAppError(error)).toBe(true);
    if (!isAppError(error)) throw new Error("expected an AppError");
    expect(error.code).toBe("connection-closed");

    await waitFor(
      () => fixture.agent.store.getState().connection.status === "failed",
      5_000,
      "the failed connection state",
    );

    await fixture.agent.dispose();
    expect(fixture.agent.store.getState().connection.status).toBe("closed");
    expect(fixture.agent.processManager.liveCount).toBe(0);
    expect(_isProcessAlive(pid)).toBe(false);
  });

  it("rejects an already-aborted task without sending a prompt", async () => {
    const fixture = await startAgent("default");
    await fixture.agent.createSession();

    const controller = new AbortController();
    controller.abort();

    const error: unknown = await fixture.agent
      .runTask("never sent", { signal: controller.signal })
      .catch((reason: unknown) => reason);
    expect((error as { readonly name?: string }).name).toBe("AbortError");

    const methods = readJsonl<{ method: string }>(fixture.logPath).map(
      (entry) => entry.method,
    );
    expect(methods).toContain("session/new");
    expect(methods).not.toContain("session/prompt");

    await expectReaped(fixture);
  });

  it("selects a model via session/set_config_option before the prompt", async () => {
    const fixture = await startAgent("stream", {
      args: [FAKE_AGENT, "--scenario", "stream", "--scenario", "model"],
    });
    const handle = await fixture.agent.createSession();
    const advertised = handle.configOptions?.find((option) => option.id === "model");
    expect(advertised?.value).toBe("fake-model-a");
    expect(advertised?.options?.map((choice) => choice.value)).toEqual([
      "fake-model-a",
      "fake-model-b",
    ]);

    await expect(fixture.agent.setModel("nope")).rejects.toThrow(/unknown model 'nope'/);

    const confirmed = await fixture.agent.setModel("fake-model-b");
    expect(confirmed.value).toBe("fake-model-b");

    const result = await fixture.agent.runTask("say hello");
    expect(result.stopReason).toBe("end_turn");

    const events = readJsonl<FakeEvent>(fixture.eventsPath);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "set_config_option",
        configId: "model",
        value: "fake-model-b",
      }),
    );
    const methods = readJsonl<{ method: string }>(fixture.logPath).map(
      (entry) => entry.method,
    );
    expect(methods.indexOf("session/set_config_option")).toBeGreaterThan(-1);
    expect(methods.indexOf("session/set_config_option")).toBeLessThan(
      methods.indexOf("session/prompt"),
    );

    await expectReaped(fixture);
  });

  it("retries initialize without elicitation when the runtime refuses it on a live connection (N7)", async () => {
    const fixture = await startAgent("stream", {
      args: [FAKE_AGENT, "--scenario", "stream", "--scenario", "init-refuse-elicitation"],
      handlers: { elicitationCreate: async () => ({ action: "decline" } as never) },
    });
    expect(fixture.agent.ledger.advertised.elicitation).toBeUndefined();

    await fixture.agent.createSession();
    const result = await fixture.agent.runTask("say hello");
    expect(result.stopReason).toBe("end_turn");

    await expectReaped(fixture);
  });

  it("replaces the child (after confirmed teardown) when the refusal ends the connection (N7)", async () => {
    const fixture = await startAgent("stream", {
      args: [
        FAKE_AGENT,
        "--scenario",
        "stream",
        "--scenario",
        "init-refuse-elicitation-close",
      ],
      handlers: { elicitationCreate: async () => ({ action: "decline" } as never) },
    });
    // The replacement child never advertises elicitation again.
    expect(fixture.agent.ledger.advertised.elicitation).toBeUndefined();

    await fixture.agent.createSession();
    const result = await fixture.agent.runTask("say hello");
    expect(result.stopReason).toBe("end_turn");

    await expectReaped(fixture);
  });

  it("fails startup without retry when the agent dies during initialize (N7 transport death)", async () => {
    const project = makeProject("vibe-int-init-crash-");
    await expect(
      createVibeAgent({
        projectDir: project,
        executablePath: process.execPath,
        args: [FAKE_AGENT, "--scenario", "stream", "--scenario", "init-crash"],
        env: { FAKE_AGENT_EVENTS: join(project, ".events.jsonl") },
        clientInfo: { name: "vibe-integration", version: "0.0.0" },
        logger: NULL_LOGGER,
        handlers: { elicitationCreate: async () => ({ action: "decline" } as never) },
      }),
    ).rejects.toMatchObject({ code: "connection-closed" });
  });
});
