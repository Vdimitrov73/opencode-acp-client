/**
 * Integration tests: the permission manager against the fake agent subprocess.
 *
 * The fake agent's `permission` scenario requests `session/request_permission`
 * for a dangerous `execute` tool call with allow_once / allow_always /
 * reject_once options, and records the outcome it observed. These tests cover
 * the three end-to-end paths a user can produce: grant once, reject, and no
 * answer at all (session cancel / fail-closed deny).
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import { AcpClient, type SessionUpdateEvent } from "../../src/acp/index.js";
import {
  PermissionManager,
  type PermissionManagerEvent,
} from "../../src/permissions/index.js";
import { ProcessManager, type ManagedProcessHandle } from "../../src/process/index.js";

const TMP_ROOT = tmpdir();
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

interface Harness {
  readonly project: string;
  readonly handle: ManagedProcessHandle;
  readonly processManager: ProcessManager;
  readonly client: AcpClient;
  events(): FakeEvent[];
  cleanup(): Promise<void>;
}

const harnesses: Harness[] = [];

async function startHarness(scenario = "permission"): Promise<Harness> {
  const project = mkdtempSync(join(TMP_ROOT, "perm-int-"));
  const eventsPath = join(project, ".fake-events.jsonl");
  const logPath = join(project, ".fake-requests.jsonl");

  const processManager = new ProcessManager({ startupTimeoutMs: 10_000 });
  const handle = await processManager.spawnAgent({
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
    clientInfo: { name: "opencode-acp-client-permission-test", version: "0.0.0" },
    requestTimeoutMs: 10_000,
  });
  await client.start();

  const harness: Harness = {
    project,
    handle,
    processManager,
    client,
    events: () => readJsonl<FakeEvent>(eventsPath),
    cleanup: async () => {
      await client.close();
      await processManager.shutdown(handle, {
        stdinEndWaitMs: 500,
        termWaitMs: 500,
        killWaitMs: 500,
        postExitDrainMs: 50,
      });
      processManager.killAllSync();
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
      harness.processManager.killAllSync();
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
): Promise<{ result: acp.PromptResponse; updates: readonly SessionUpdateEvent[] }> {
  const updates: SessionUpdateEvent[] = [];
  const unsubscribe = harness.client.onUpdate((event) => {
    if (event.sessionId === sessionId) updates.push(event);
  });
  try {
    const result = await harness.client.request<acp.PromptResponse>(
      acp.methods.agent.session.prompt,
      { sessionId, prompt: [{ type: "text", text: "run tests" }] },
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

function permissionOutcomes(harness: Harness): FakeEvent[] {
  return harness.events().filter((event) => event.event === "permission_outcome");
}

describe("permission manager against the fake agent", () => {
  it("sends allow_once for a dangerous execute request and the turn ends", async () => {
    const harness = await startHarness();
    const permissions = new PermissionManager({ timeoutMs: 5000 });
    permissions.registerAsHandler(harness.client);

    const requests: PermissionManagerEvent[] = [];
    permissions.subscribe((event) => {
      requests.push(event);
      if (event.type !== "request") return;
      // The tool call is `execute`, so the manager must be waiting here: the
      // explicit interactive answer is the only thing that can approve it.
      expect(event.request.dangerous).toBe(true);
      permissions.answer(event.request.id, "allow_once");
    });

    const sessionId = await openSession(harness);
    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("end_turn");
    expect(textOf(updates)).toContain("Permission granted.");
    expect(permissionOutcomes(harness)).toEqual([
      { event: "permission_outcome", outcome: "selected", optionId: "allow_once" },
    ]);
    expect(requests.filter((event) => event.type === "request")).toHaveLength(1);
    expect(requests.some((event) => event.type === "resolved")).toBe(true);
    expect(permissions.pendingCount).toBe(0);
  });

  it("maps reject_once to cancelled, which the agent reports as a refusal", async () => {
    const harness = await startHarness();
    const permissions = new PermissionManager({ timeoutMs: 5000 });
    permissions.registerAsHandler(harness.client);
    permissions.subscribe((event) => {
      if (event.type !== "request") return;
      permissions.answer(event.request.id, "reject_once");
    });

    const sessionId = await openSession(harness);
    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("refusal");
    expect(textOf(updates)).toContain("Permission denied.");
    expect(permissionOutcomes(harness)).toEqual([
      { event: "permission_outcome", outcome: "cancelled", optionId: null },
    ]);
  });

  it("denies pending permissions on cancel, so the agent sees a refusal", async () => {
    const harness = await startHarness();
    const permissions = new PermissionManager({ timeoutMs: 5000 });
    permissions.registerAsHandler(harness.client);

    const resolved: PermissionManagerEvent[] = [];
    permissions.subscribe((event) => {
      resolved.push(event);
      if (event.type !== "request") return;
      // Deliberately no answer: the session is being cancelled instead.
      void Promise.resolve().then(() => {
        expect(permissions.cancelAllPending("session-cancel")).toBe(1);
      });
    });

    const sessionId = await openSession(harness);
    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("refusal");
    expect(textOf(updates)).toContain("Permission denied.");
    expect(permissionOutcomes(harness)).toEqual([
      { event: "permission_outcome", outcome: "cancelled", optionId: null },
    ]);
    const resolvedEvent = resolved.find((event) => event.type === "resolved");
    expect(resolvedEvent).toEqual({
      type: "resolved",
      requestId: "perm-1",
      outcome: { kind: "cancelled" },
    });
    expect(permissions.pendingCount).toBe(0);
    expect(harness.client.status).toBe("ready");
  });

  it("fails closed with no listener even when the policy says allow", async () => {
    const harness = await startHarness();
    // The critic case: a permissive config must not approve a shell command
    // when nobody is there to confirm it.
    const permissions = new PermissionManager({
      policy: { defaultMode: "allow" },
      timeoutMs: 5000,
    });
    permissions.registerAsHandler(harness.client);

    const sessionId = await openSession(harness);
    const { result, updates } = await prompt(harness, sessionId);

    expect(result.stopReason).toBe("refusal");
    expect(textOf(updates)).toContain("Permission denied.");
    expect(permissionOutcomes(harness)).toEqual([
      { event: "permission_outcome", outcome: "cancelled", optionId: null },
    ]);
  });
});
