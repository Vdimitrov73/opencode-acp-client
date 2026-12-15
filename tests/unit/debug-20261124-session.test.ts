/**
 * Debug repro tests for plan 20261124-win-tui-debug, question 2:
 * is each session/update applied to the store exactly once end-to-end?
 *
 * Wiring evidence: AcpClient.onUpdate is registered once in the
 * SessionManager constructor (src/session/manager.ts:120-122) and the only
 * caller of store.applyUpdate is routeUpdate (src/session/manager.ts:475).
 * the diagnostic CLI (src/cli/) never subscribes to client updates, and
 * store.applyNotification has no production caller (only tests), so the
 * wildcard onNotification handler in src/acp/client.ts:458-468 only logs.
 *
 * These tests prove the exactly-once property over a real in-process NDJSON
 * wire: one notice notification + one usage_update during a prompt must
 * produce exactly one store commit each (no double-apply), i.e. one notice
 * segment per notification.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import type { ProcessHandle } from "../../src/core/process.js";
import type { NoticeSegment, Segment, ViewState } from "../../src/core/index.js";
import { AcpClient } from "../../src/acp/index.js";
import { createStateStore, type StateStore } from "../../src/state/index.js";
import { SessionManager } from "../../src/session/index.js";

const TMP_ROOT = tmpdir();

interface InProcessAgent {
  readonly handle: ProcessHandle;
  close(): void;
}

function createAgent(onPrompt: (ctx: acp.AgentRequestContext<acp.PromptRequest>) => Promise<acp.PromptResponse>): InProcessAgent {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();

  const handle: ProcessHandle = {
    pid: 5252,
    stdin: toAgent,
    stdout: toClient,
    stderr: new PassThrough(),
    exited: new Promise<never>(() => undefined),
    startupTimedOut: false,
    running: true,
    onExit: () => () => undefined,
    onStderrLine: () => () => undefined,
    stderrTail: () => [],
    waitForExit: () => new Promise<never>(() => undefined),
    kill: () => true,
  };

  const app = acp.agent({ name: "debug-agent" });
  app.onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: 1,
    agentCapabilities: { sessionCapabilities: { close: {} } },
    agentInfo: { name: "debug-vibe", version: "0.0.0" },
    authMethods: [],
  }));
  app.onRequest(acp.methods.agent.session.new, () => ({ sessionId: "sess-debug-1" }));
  app.onRequest(acp.methods.agent.session.prompt, (ctx) => onPrompt(ctx));
  app.onRequest(acp.methods.agent.session.close, () => ({}));
  app.onRequest("*", (ctx) => {
    throw acp.RequestError.methodNotFound(ctx.method);
  });
  app.onNotification("*", () => undefined);

  const connection = app.connect(
    acp.ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent)),
  );

  return {
    handle,
    close: () => {
      connection.close();
    },
  };
}

interface Harness {
  readonly agent: InProcessAgent;
  readonly client: AcpClient;
  readonly store: StateStore;
  readonly manager: SessionManager;
  readonly project: string;
}

const live: Harness[] = [];

async function startHarness(
  onPrompt: (ctx: acp.AgentRequestContext<acp.PromptRequest>) => Promise<acp.PromptResponse>,
): Promise<Harness> {
  const project = mkdtempSync(join(TMP_ROOT, "debug-20261124-session-"));
  const agent = createAgent(onPrompt);
  const client = new AcpClient({
    process: agent.handle,
    clientInfo: { name: "debug-client", version: "0.0.0" },
  });
  await client.start();
  const store = createStateStore({ projectDir: project });
  const manager = new SessionManager({ client, store });
  const harness: Harness = { agent, client, store, manager, project };
  live.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of live.splice(0)) {
    try {
      await harness.manager.shutdown();
    } catch {
      // teardown must not mask the assertion
    }
    await harness.client.close();
    harness.agent.close();
    rmSync(harness.project, { recursive: true, force: true });
  }
});

function allSegments(state: ViewState): readonly Segment[] {
  return [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail?.segments ?? []),
  ];
}

const noticeUpdate = (title: string): acp.SessionUpdate =>
  ({
    sessionUpdate: "notice",
    severity: "info",
    title,
    description: "desc",
  }) as acp.SessionUpdate;

const usageUpdate = (used: number, size: number): acp.SessionUpdate =>
  ({ sessionUpdate: "usage_update", used, size }) as acp.SessionUpdate;

describe("debug 20261124 question 2: exactly-once update application", () => {
  it("one notice + one usage_update over the wire produce exactly one commit each (no double-apply)", async () => {
    const harness = await startHarness(async (ctx) => {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: noticeUpdate("Debug notice"),
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: usageUpdate(120_000, 940_000),
      });
      return { stopReason: "end_turn" };
    });
    await harness.manager.newSession(harness.project);

    let commits = 0;
    const unsubscribe = harness.store.subscribe(() => {
      commits += 1;
    });

    await harness.manager.prompt("hello");
    unsubscribe();

    const state = harness.store.getState();
    const notices = allSegments(state).filter(
      (segment): segment is NoticeSegment => segment.kind === "notice",
    );
    // Exactly one notice segment per notification: the notice update and the
    // usage_update each landed once. A double subscription would show 2+
    // segments per notification (4 total here).
    expect(notices).toHaveLength(2);
    expect(notices.map((n) => n.title).sort()).toEqual(["Context usage", "Debug notice"]);
    // 2 session/update notifications + 1 finishTurn commit, each applied once.
    expect(commits).toBe(3);
    expect(state.errors).toEqual([]);
    expect(state.unknownUpdates).toEqual([]);
  });

  it("records the prompt-response usage in the store and the result", async () => {
    const harness = await startHarness(async () => {
      // vibe 3.1.2 sends token totals on the (unstable) PromptResponse.usage
      // field; the stable SDK type omits it, so the fixture casts.
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      } as unknown as acp.PromptResponse;
    });
    await harness.manager.newSession(harness.project);

    const result = await harness.manager.prompt("hello");

    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });
    expect(harness.store.getState().usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });
    expect(harness.store.getState().errors).toEqual([]);
  });

  it("a malformed prompt-response usage does not fail the completed turn", async () => {
    const harness = await startHarness(async () => {
      return {
        stopReason: "end_turn",
        usage: { inputTokens: "ten" },
      } as unknown as acp.PromptResponse;
    });
    await harness.manager.newSession(harness.project);

    const result = await harness.manager.prompt("hello");

    expect(result.stopReason).toBe("end_turn");
    expect(result.usage).toBeUndefined();
    expect(harness.store.getState().usage).toBeNull();
    expect(harness.store.getState().errors).toEqual([]);
  });
});
