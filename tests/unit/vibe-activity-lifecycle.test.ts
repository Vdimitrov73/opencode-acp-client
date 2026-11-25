/**
 * Emitter lifecycle: ordering, cancel, post-terminal drop, rebinding and the
 * permission stream (plan 20261125-vibe-live-activity, w3-core-activity;
 * architecture.md rev 2 sections 5/9, research/acp-mapping.md sections 3/5).
 *
 * Failure modes covered: terminal ordering drift (final text after completed),
 * late notifications reopening a closed turn, cancel emitting a duplicate
 * terminal, a failed turn accepting more updates, permission outcomes losing
 * their request metadata, an unbounded permission lookup.
 */

import { describe, expect, it } from "vitest";
import type { CapabilityLedger, SessionUpdateEvent } from "../../src/acp/index.js";
import type { Logger } from "../../src/core/logging.js";
import { toSessionId, toToolCallId } from "../../src/core/types.js";
import { NULL_LOGGER, SecretRedactor } from "../../src/logging/index.js";
import type { PermissionManagerEvent } from "../../src/permissions/index.js";
import { ActivityEmitter, type ActivityEvent } from "../../src/vibe/index.js";

const INVOCATION = "inv-lifecycle-1";
const SESSION = "sess-lifecycle-1";

function update(raw: Record<string, unknown>): SessionUpdateEvent {
  return {
    sessionId: SESSION,
    update: raw as unknown as SessionUpdateEvent["update"],
    raw: { sessionId: SESSION, update: raw } as unknown as SessionUpdateEvent["raw"],
  };
}

interface Harness {
  readonly emitter: ActivityEmitter;
  readonly events: ActivityEvent[];
  readonly types: () => string[];
  readonly feed: (raw: Record<string, unknown>) => void;
}

function harness(options: { readonly logger?: Logger } = {}): Harness {
  const events: ActivityEvent[] = [];
  const emitter = new ActivityEmitter({
    invocationId: INVOCATION,
    onActivity: (event) => events.push(event),
    redactor: new SecretRedactor({}, []),
    now: () => 42,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  return {
    emitter,
    events,
    types: () => events.map((event) => event.type),
    feed: (raw) => emitter.mapSessionUpdate(update(raw)),
  };
}

const LEDGER = {
  protocolVersion: 1,
  agentInfo: { name: "fake-vibe", version: "0.0.0-test" },
  advertised: {},
  supported: new Set<string>(),
  authMethods: [],
  raw: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
} as unknown as CapabilityLedger;

function chunk(text: string): Record<string, unknown> {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

function permission(requestId: string, idx: number): PermissionManagerEvent {
  return {
    type: "request",
    request: {
      id: requestId,
      sessionId: toSessionId(SESSION),
      toolCall: {
        toolCallId: toToolCallId(`tc-${idx}`),
        title: "Execute: rm -rf build",
        name: "execute",
        kind: "execute",
      },
      options: [],
      dangerous: true,
      receivedAt: 1,
    },
  };
}

describe("activity emitter lifecycle", () => {
  it("emits the startup sequence and flushes text before the terminal event", () => {
    const { emitter, types, feed } = harness();
    emitter.invocationStarted();
    emitter.processStarted(4321);
    emitter.acpInitialized(LEDGER);
    emitter.sessionCreated({ sessionId: SESSION, cwd: "/tmp/project" });
    emitter.promptSubmitted();
    feed(chunk("Hello "));
    feed(chunk("world"));
    feed({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thinking" },
    });
    emitter.settleCompleted("end_turn");

    expect(types()).toEqual([
      "invocation_started",
      "process_started",
      "acp_initialized",
      "session_created",
      "prompt_submitted",
      "assistant_chunk",
      "assistant_chunk",
      "reasoning_activity",
      "assistant_completed",
      "reasoning_activity",
      "completed",
    ]);
  });

  it("carries the lifecycle payloads the panel needs", () => {
    const { emitter, events } = harness();
    emitter.invocationStarted();
    emitter.processStarted(4321);
    emitter.acpInitialized(LEDGER);
    emitter.sessionCreated({ sessionId: SESSION, cwd: "/tmp/project" });
    emitter.promptSubmitted();
    emitter.settleCompleted("max_tokens");

    expect(events[0]).toMatchObject({
      invocationId: INVOCATION,
      at: 42,
      type: "invocation_started",
    });
    expect(events[1]).toMatchObject({ type: "process_started", pid: 4321 });
    expect(events[2]).toMatchObject({
      type: "acp_initialized",
      protocolVersion: 1,
      agentName: "fake-vibe",
      agentVersion: "0.0.0-test",
    });
    expect(events[3]).toMatchObject({
      type: "session_created",
      sessionId: SESSION,
      cwd: "/tmp/project",
    });
    expect(events[4]).toMatchObject({ type: "prompt_submitted", sessionId: SESSION });
    expect(events[5]).toMatchObject({ type: "completed", stopReason: "max_tokens" });
    expect(emitter.isTerminal).toBe(true);
    expect(emitter.isTurnActive).toBe(false);
  });

  it("closes the turn on cancel and drops the agent's late updates", () => {
    const { emitter, types, feed } = harness();
    emitter.sessionCreated({ sessionId: SESSION, cwd: "/tmp/project" });
    emitter.promptSubmitted();
    feed(chunk("chunk"));
    feed(chunk("late 1"));
    emitter.cancelTurn();
    feed(chunk("late 2"));
    emitter.settleCompleted("cancelled");

    expect(types()).toEqual([
      "session_created",
      "prompt_submitted",
      "assistant_chunk",
      "assistant_chunk",
      "cancelled",
    ]);
  });

  it("ignores cancel when no turn is open", () => {
    const { emitter, types } = harness();
    emitter.sessionCreated({ sessionId: SESSION, cwd: "/tmp/project" });
    emitter.cancelTurn();
    expect(types()).toEqual(["session_created"]);
  });

  it("maps an agent-side cancelled stop reason without duplicating the terminal", () => {
    const { emitter, types } = harness();
    emitter.promptSubmitted();
    emitter.settleCompleted("cancelled");
    emitter.settleCompleted("end_turn");
    expect(types()).toEqual(["prompt_submitted", "cancelled"]);
  });

  it("drops updates after failure and ignores a second failure", () => {
    const { emitter, types, feed } = harness();
    emitter.promptSubmitted();
    emitter.fail("connection closed");
    feed(chunk("late"));
    emitter.fail("again");
    expect(types()).toEqual(["prompt_submitted", "failed"]);
  });

  it("reopens the drop flag at the next prompt and at a new session", () => {
    const { emitter, types, feed } = harness();
    emitter.sessionCreated({ sessionId: SESSION, cwd: "/tmp/project" });
    emitter.promptSubmitted();
    emitter.settleCompleted("end_turn");
    feed(chunk("late"));
    emitter.promptSubmitted();
    feed(chunk("turn two"));
    expect(types()).toEqual([
      "session_created",
      "prompt_submitted",
      "completed",
      "prompt_submitted",
      "assistant_chunk",
    ]);

    emitter.settleCompleted("end_turn");
    emitter.sessionCreated({ sessionId: "sess-2", cwd: "/tmp/project" });
    feed(chunk("turn three"));
    expect(types().at(-1)).toBe("assistant_chunk");
  });

  it("emits process_exited even after a terminal event, exactly once", () => {
    const { emitter, types } = harness();
    emitter.promptSubmitted();
    emitter.settleCompleted("end_turn");
    emitter.processExited({ code: 0, signal: null, intentional: true });
    emitter.processExited({ code: 1, signal: "SIGTERM", intentional: false });
    expect(types()).toEqual(["prompt_submitted", "completed", "process_exited"]);
  });

  it("maps permission request/approve/reject/timeout with request metadata", () => {
    const { emitter, events } = harness();
    emitter.promptSubmitted();
    emitter.permissionEvent(permission("perm-1", 1));
    emitter.permissionEvent({
      type: "resolved",
      requestId: "perm-1",
      outcome: { kind: "selected", optionId: "allow_once" },
    });
    emitter.permissionEvent(permission("perm-2", 2));
    emitter.permissionEvent({
      type: "resolved",
      requestId: "perm-2",
      outcome: { kind: "cancelled" },
    });
    emitter.permissionEvent(permission("perm-3", 3));
    emitter.permissionEvent({ type: "timeout", requestId: "perm-3" });
    // The manager's follow-up resolved(cancelled) must not duplicate the timeout.
    emitter.permissionEvent({
      type: "resolved",
      requestId: "perm-3",
      outcome: { kind: "cancelled" },
    });

    expect(events.map((event) => event.type)).toEqual([
      "prompt_submitted",
      "permission_requested",
      "permission_approved",
      "permission_requested",
      "permission_rejected",
      "permission_requested",
      "permission_timed_out",
    ]);
    expect(events[1]).toMatchObject({
      type: "permission_requested",
      requestId: "perm-1",
      toolCallId: "tc-1",
      title: "Execute: rm -rf build",
      kind: "execute",
      sessionId: SESSION,
    });
  });

  it("ignores outcomes for untracked requests and bounds the lookup", () => {
    const { emitter, events } = harness();
    emitter.promptSubmitted();
    emitter.permissionEvent({
      type: "resolved",
      requestId: "perm-unknown",
      outcome: { kind: "cancelled" },
    });
    expect(events).toHaveLength(1);

    for (let index = 0; index < 80; index += 1) {
      emitter.permissionEvent(permission(`perm-${index}`, index));
    }
    // Oldest tracked requests were evicted; their outcomes are ignored.
    emitter.permissionEvent({
      type: "resolved",
      requestId: "perm-0",
      outcome: { kind: "cancelled" },
    });
    const afterEvicted = events.length;
    emitter.permissionEvent({
      type: "resolved",
      requestId: "perm-79",
      outcome: { kind: "cancelled" },
    });
    expect(events.length).toBe(afterEvicted + 1);
  });

  it("drops permission events once the turn is terminal", () => {
    const { emitter, types } = harness();
    emitter.promptSubmitted();
    emitter.settleCompleted("end_turn");
    emitter.permissionEvent(permission("perm-1", 1));
    expect(types()).toEqual(["prompt_submitted", "completed"]);
  });

  it("survives a consumer sink that throws", () => {
    const logged: string[] = [];
    const logger = {
      debug: (message: string) => logged.push(message),
      info: (message: string) => logged.push(message),
      warn: (message: string) => logged.push(message),
      error: (message: string) => logged.push(message),
      child: () => logger,
      flush: async () => undefined,
      destination: "",
    } as unknown as Logger;
    const emitter = new ActivityEmitter({
      invocationId: INVOCATION,
      onActivity: () => {
        throw new Error("consumer exploded");
      },
      redactor: new SecretRedactor({}, []),
      logger,
    });

    expect(() => {
      emitter.invocationStarted();
      emitter.promptSubmitted();
      emitter.mapSessionUpdate(update(chunk("still mapped")));
      emitter.settleCompleted("end_turn");
    }).not.toThrow();
    expect(logged).toContain("onActivity handler failed");
  });

  it("works without a sink and without a logger", () => {
    const emitter = new ActivityEmitter({
      invocationId: INVOCATION,
      redactor: new SecretRedactor({}, []),
      logger: NULL_LOGGER,
    });
    emitter.invocationStarted();
    emitter.promptSubmitted();
    emitter.mapSessionUpdate(update(chunk("no sink")));
    emitter.settleCompleted("end_turn");
    expect(emitter.isTerminal).toBe(true);
  });
});
