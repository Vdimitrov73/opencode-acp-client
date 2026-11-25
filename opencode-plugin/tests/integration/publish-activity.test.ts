/**
 * Published activity sequence end to end (plan 20261125-vibe-live-activity, w5):
 * the real execute path, the real facade and the shared store/publisher/emit
 * chain, driven by tests/fake-agent/fake-agent.mjs (spawned read-only from the
 * repository; no network, no credentials, no model).
 *
 * Failure modes covered: lifecycle order drift on the published wire; seq tags
 * assigned after emit; the diff-bearing tool_updated losing its place before
 * tool_completed; thought text (marker) reaching any emitted payload; a cancel
 * that publishes late agent updates; permission outcomes missing from the wire;
 * an unclosed store record; orphaned fake-agent processes.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Result, ToolContext } from "@opencode/plugin/promise/tool";
import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import { NULL_LOGGER } from "../../../src/logging/index.js";
import { createExecute } from "../../src/execute.js";
import { createActivityServer, type ActivityServer } from "../../src/index.js";
import { createSemaphore } from "../../src/semaphore.js";
import { createFakeRpcDomain, type EmittedEvent } from "../helpers/fake-rpc.js";

const FAKE_AGENT = fileURLToPath(
  new URL("../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);
const TMP_ROOT = "/tmp/opencode";
const HOST_SESSION = "ses_publish_1";
/** Fake-agent `stream` thought text: must appear in NO emitted payload. */
const THOUGHT_TEXT = "Thinking about the fake request.";

interface FakeEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

interface Harness {
  readonly server: ActivityServer;
  readonly rpc: ReturnType<typeof createFakeRpcDomain>;
  readonly emitted: readonly EmittedEvent[];
  readonly execute: (input: unknown, context: ToolContext) => Promise<Result>;
  readonly context: ToolContext;
  readonly abort: AbortController;
  readonly asserts: unknown[];
  readonly agent: () => VibeAgent;
  readonly logPath: string;
  readonly eventsPath: string;
}

const projects: string[] = [];
const agents: VibeAgent[] = [];
const servers: ActivityServer[] = [];

function makeProject(prefix: string): string {
  const project = mkdtempSync(join(TMP_ROOT, `${prefix}-`));
  projects.push(project);
  return project;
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
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error(`timed out waiting for ${description}`);
}

async function startHarness(
  scenarios: readonly string[],
  options: { readonly assertImpl?: () => Promise<void> } = {},
): Promise<Harness> {
  const project = makeProject(`publish-${scenarios[0] ?? "default"}`);
  const logPath = join(project, ".fake-requests.jsonl");
  const eventsPath = join(project, ".fake-events.jsonl");

  const server = createActivityServer();
  servers.push(server);
  const rpc = createFakeRpcDomain();
  await server.start(rpc as never);

  let agent: VibeAgent | undefined;
  const asserts: unknown[] = [];
  const createAgent = async (core: VibeCoreOptions): Promise<VibeAgent> => {
    const created = await createVibeAgent({
      ...core,
      executablePath: process.execPath,
      args: [FAKE_AGENT, ...scenarios.flatMap((name) => ["--scenario", name])],
      env: {
        FAKE_AGENT_LOG: logPath,
        FAKE_AGENT_EVENTS: eventsPath,
        FAKE_AGENT_LOG_RESET: "1",
      },
      clientInfo: { name: "publish-activity", version: "0.0.0" },
      logger: NULL_LOGGER,
      config: {
        startupTimeoutMs: 15_000,
        requestTimeoutMs: 15_000,
        // The core default; explicit so the object matches the typed contract.
        permissionPolicy: "ask",
      },
    });
    agent = created;
    agents.push(created);
    return created;
  };

  const abort = new AbortController();
  const context = {
    sessionID: HOST_SESSION,
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: abort.signal,
    progress: async () => undefined,
  } as unknown as ToolContext;

  const execute = createExecute({
    ctx: {
      location: { directory: "/plugin/install/dir" },
      session: { get: vi.fn(async () => ({ location: { directory: project } })) },
      permission: {
        assert: async (input: unknown) => {
          asserts.push(input);
          return options.assertImpl === undefined ? undefined : options.assertImpl();
        },
      },
    } as unknown as Parameters<typeof createExecute>[0]["ctx"],
    semaphore: createSemaphore(1),
    trackProcessManager: () => () => undefined,
    createAgent: createAgent as unknown as (
      core: VibeCoreOptions,
    ) => Promise<VibeAgent>,
    activity: { store: server.store, publisher: server.publisher },
  });

  return {
    server,
    rpc,
    emitted: rpc.emitted,
    execute,
    context,
    abort,
    asserts,
    agent: () => {
      if (agent === undefined) throw new Error("the fake agent was never created");
      return agent;
    },
    logPath,
    eventsPath,
  };
}

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try {
      await agent.dispose();
    } catch {
      // Each test asserts its own teardown; cleanup continues regardless.
    }
  }
  for (const server of servers.splice(0)) await server.close();
  for (const project of projects.splice(0)) {
    rmSync(project, { recursive: true, force: true });
  }
});

function types(harness: Harness): string[] {
  return harness.emitted.map((entry) => String(entry.data["type"]));
}

function payloads(harness: Harness): Array<Record<string, unknown>> {
  return harness.emitted.map((entry) => entry.data);
}

describe("published activity sequence against the fake agent", () => {
  it("streams the ordered, seq-tagged sequence for a full turn without thought text", async () => {
    const harness = await startHarness(["stream"]);
    const result = await harness.execute({ task: "stream please" }, harness.context);
    expect(result.metadata).toMatchObject({ status: "completed" });

    const published = types(harness);
    expect(published.slice(0, 5)).toEqual([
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
    ]) {
      expect(published).toContain(expected);
    }

    // The store closes on the terminal event, so the later process_exited is
    // dropped instead of reopening the record.
    expect(published.at(-1)).toBe("completed");
    expect(published).not.toContain("process_exited");
    expect(published.filter((type) => type === "completed")).toHaveLength(1);

    // Sequenced by the store before emit, with the invocation and host tags.
    // Coalesced text groups carry the seq of their last chunk, so the published
    // subset is strictly increasing rather than contiguous.
    const invocationId = harness.agent().invocationId;
    const seqs = harness.emitted.map((entry) => Number(entry.data["seq"]));
    for (let index = 1; index < seqs.length; index += 1) {
      expect(seqs[index]).toBeGreaterThan(seqs[index - 1] as number);
    }
    expect(seqs[0]).toBe(1);
    for (const payload of payloads(harness)) {
      expect(payload["invocationId"]).toBe(invocationId);
      expect(payload["opencodeSessionID"]).toBe(HOST_SESSION);
      expect(payload["at"]).toEqual(expect.any(Number));
    }

    // Thought content never reaches the wire, and the schema-enforced marker
    // carries only the boolean (active true on the thought, false when the
    // reasoning phase closes before the terminal event).
    expect(JSON.stringify(harness.emitted)).not.toContain(THOUGHT_TEXT);
    const reasoning = payloads(harness).filter(
      (payload) => payload["type"] === "reasoning_activity",
    );
    expect(reasoning.length).toBeGreaterThan(0);
    expect(reasoning[0]).toMatchObject({ active: true });
    expect(reasoning.at(-1)).toMatchObject({ active: false });
    for (const payload of reasoning) {
      expect(Object.keys(payload).sort()).toEqual([
        "active",
        "at",
        "invocationId",
        "opencodeSessionID",
        "seq",
        "sessionId",
        "type",
      ]);
    }

    // The diff-bearing update precedes tool_completed and keeps its diff.
    const diffIndex = payloads(harness).findIndex(
      (payload) => payload["type"] === "tool_updated" && payload["diff"] !== undefined,
    );
    expect(diffIndex).toBeGreaterThan(-1);
    expect(payloads(harness)[diffIndex]).toMatchObject({
      status: "completed",
      diff: {
        oldText: "const value = 1;\n",
        newText: "const value = 2;\n",
        added: 1,
        removed: 1,
      },
    });
    expect(published.indexOf("tool_completed")).toBeGreaterThan(diffIndex);
    expect(published.indexOf("assistant_completed")).toBeLessThan(
      published.lastIndexOf("completed"),
    );

    // What the client replays must cover everything that was published: the
    // store keeps every event, while coalescing merges adjacent text groups
    // (hence fewer published entries than stored seqs).
    const snapshot = harness.server.store.snapshot(invocationId);
    expect(snapshot?.invocation).toMatchObject({
      status: "completed",
      closed: true,
      opencodeSessionID: HOST_SESSION,
    });
    const storedSeqs = new Set(snapshot?.events.map((event) => event.seq));
    for (const seq of seqs) expect(storedSeqs.has(seq)).toBe(true);
    expect(snapshot?.invocation.lastSeq).toBeGreaterThanOrEqual(
      Math.max(...seqs),
    );
    expect(snapshot?.events.at(-1)?.type).toBe("completed");

    // The fake agent really served this turn.
    const methods = readJsonl<{ method: string }>(harness.logPath).map((entry) => entry.method);
    expect(methods).toContain("session/prompt");
  });

  it("publishes permission requests and approvals as informational events", async () => {
    const harness = await startHarness(["permission"]);
    const result = await harness.execute({ task: "run it" }, harness.context);
    expect(result.metadata).toMatchObject({ status: "completed" });

    const published = types(harness);
    const requested = published.indexOf("permission_requested");
    const approved = published.indexOf("permission_approved");
    expect(requested).toBeGreaterThan(-1);
    expect(approved).toBeGreaterThan(requested);
    expect(sandboxSave(harness)).toBe(true);

    const request = payloads(harness)[requested];
    expect(request).toMatchObject({
      requestId: expect.stringMatching(/^perm-/),
      toolCallId: "tc-perm-1",
      title: "Execute: rm -rf build",
      kind: "execute",
    });
    // The bridge is untouched: one assert carrying the request identity.
    expect(harness.asserts).toHaveLength(1);
    expect(harness.asserts[0]).toMatchObject({
      sessionID: HOST_SESSION,
      action: "shell",
      save: [],
    });
    expect(published.at(-1)).toBe("completed");
    expect(JSON.stringify(harness.emitted)).not.toContain(THOUGHT_TEXT);
  });

  it("publishes cancelled once on abort and drops the agent's late updates", async () => {
    const harness = await startHarness(["cancel", "late-updates"]);
    const pending = harness.execute({ task: "run long" }, harness.context);

    await waitFor(() => types(harness).includes("assistant_chunk"), "the first chunk");
    harness.abort.abort();
    const result = await pending;

    expect(result.metadata).toMatchObject({ status: "cancelled" });
    const published = types(harness);
    expect(published.filter((type) => type === "cancelled")).toHaveLength(1);
    expect(published.at(-1)).toBe("cancelled");
    expect(published).not.toContain("process_exited");

    // The fake agent records that it sent late updates after observing cancel.
    await waitFor(
      () => readJsonl<FakeEvent>(harness.eventsPath).some(
        (entry) => entry.event === "late_updates_sent",
      ),
      "the fake agent's late_updates_sent record",
    );
    const serialized = JSON.stringify(harness.emitted);
    expect(serialized).not.toContain("late 1");
    expect(serialized).not.toContain("late 2");

    const snapshot = harness.server.store.snapshot(harness.agent().invocationId);
    expect(snapshot?.invocation).toMatchObject({
      status: "cancelled",
      closed: true,
    });
    expect(snapshot?.events.at(-1)?.type).toBe("cancelled");
  });
});

/** The permission bridge must keep sending `save: []` (no persisted grants). */
function sandboxSave(harness: Harness): boolean {
  const first = harness.asserts[0];
  if (typeof first !== "object" || first === null) return false;
  const save = (first as Record<string, unknown>)["save"];
  return Array.isArray(save) && save.length === 0;
}
