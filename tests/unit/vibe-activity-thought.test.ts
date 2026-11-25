/**
 * Thought exclusion (DoD 16, GLOBAL): agent_thought_chunk maps to a text-less
 * reasoning_activity marker and the mapper never reads update.content.
 *
 * Failure modes covered: a thought chunk leaking its text into any emitted
 * event; a later refactor reading `content` for thoughts; the marker growing a
 * text field.
 */

import { describe, expect, it } from "vitest";
import type { SessionUpdateEvent } from "../../src/acp/index.js";
import { SecretRedactor } from "../../src/logging/index.js";
import {
  ActivityEmitter,
  sanitizeActivityText,
  type ActivityEvent,
} from "../../src/vibe/index.js";

const THOUGHT_MARKER = "thought-marker-7f3a9c";
const INVOCATION = "inv-thought-1";
const SESSION = "sess-thought-1";

function update(raw: Record<string, unknown>): SessionUpdateEvent {
  return {
    sessionId: SESSION,
    update: raw as unknown as SessionUpdateEvent["update"],
    raw: { sessionId: SESSION, update: raw } as unknown as SessionUpdateEvent["raw"],
  };
}

function harness(): { readonly emitter: ActivityEmitter; readonly events: ActivityEvent[] } {
  const events: ActivityEvent[] = [];
  const emitter = new ActivityEmitter({
    invocationId: INVOCATION,
    onActivity: (event) => events.push(event),
    redactor: new SecretRedactor({}, []),
    now: () => 1,
  });
  return { emitter, events };
}

describe("agent_thought_chunk text exclusion", () => {
  it("emits only the reasoning marker and never reads the content block", () => {
    const { emitter, events } = harness();
    const thought: Record<string, unknown> = { sessionUpdate: "agent_thought_chunk" };
    Object.defineProperty(thought, "content", {
      enumerable: true,
      get() {
        throw new Error("thought content must never be read");
      },
    });

    expect(() => emitter.mapSessionUpdate(update(thought))).not.toThrow();

    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      invocationId: INVOCATION,
      at: 1,
      sessionId: SESSION,
      type: "reasoning_activity",
      active: true,
    });
    // Exactly the marker fields: no string payload exists to carry text.
    expect(Object.keys(events[0] ?? {}).sort()).toEqual(
      ["active", "at", "invocationId", "sessionId", "type"].sort(),
    );
    expect(JSON.stringify(events)).not.toContain(THOUGHT_MARKER);
  });

  it("keeps the marker text-free across a full turn with every variant", () => {
    const { emitter, events } = harness();
    emitter.invocationStarted();
    emitter.promptSubmitted();

    // The marker appears ONLY in the thought content block. Everything else
    // carries benign payloads, so any marker in an event proves a leak.
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: `thought ${THOUGHT_MARKER}` },
        messageId: "m-thought",
      }),
    );
    emitter.mapSessionUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Read file",
        kind: "read",
        status: "in_progress",
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "failed",
        content: [
          { type: "content", content: { type: "text", text: "tool output" } },
        ],
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "plan",
        entries: [{ content: "plan entry", status: "pending", priority: "low" }],
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "notice",
        severity: "warning",
        title: "notice title",
        description: "notice description",
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "usage_update",
        used: 1,
        size: 2,
        cost: { amount: 1, currency: "USD" },
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "compaction_update",
        compactionId: "c-1",
        status: "failed",
        error: "compaction error",
      }),
    );
    emitter.settleCompleted("end_turn");

    expect(events.length).toBeGreaterThan(5);
    expect(JSON.stringify(events)).not.toContain(THOUGHT_MARKER);
    expect(events.filter((event) => event.type === "reasoning_activity")).toEqual([
      expect.objectContaining({ active: true }),
      expect.objectContaining({ active: false }),
    ]);
    for (const event of events) {
      if (event.type === "reasoning_activity") {
        expect("text" in event).toBe(false);
        expect("content" in event).toBe(false);
      }
    }
  });

  it("sanitizes thought-shaped strings only when they come from non-thought sources", () => {
    // Control: the sanitizer itself must not special-case the marker, so the
    // exclusion is provably the mapper's thought branch and nothing else.
    expect(sanitizeActivityText(`x ${THOUGHT_MARKER}`, 4000)).toContain(THOUGHT_MARKER);
  });
});
