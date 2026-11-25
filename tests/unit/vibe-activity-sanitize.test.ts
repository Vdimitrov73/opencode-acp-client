/**
 * Layer-1 sanitization at the core mapper (plan 20261125-vibe-live-activity,
 * w3-core-activity; architecture.md rev 2 section 11).
 *
 * Failure modes covered: a secret-shaped value reaching an event; terminal
 * escape sequences reaching the TUI; unbounded payloads blowing the store/RPC
 * budget; a cap splitting a surrogate pair into invalid UTF-16.
 */

import { describe, expect, it } from "vitest";
import type { SessionUpdateEvent } from "../../src/acp/index.js";
import { DEFAULT_REDACTION_PATTERNS, REDACTED, SecretRedactor } from "../../src/logging/index.js";
import {
  ACTIVITY_CAPS,
  ActivityEmitter,
  truncateSurrogateSafe,
  type ActivityEvent,
} from "../../src/vibe/index.js";

const INVOCATION = "inv-sanitize-1";
const SESSION = "sess-sanitize-1";
const CANARY = "sk-testcanary1234567890abcdef";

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
    redactor: new SecretRedactor({}, DEFAULT_REDACTION_PATTERNS),
    now: () => 1,
  });
  return { emitter, events };
}

describe("layer-1 sanitization", () => {
  it("redacts secret-shaped values in every payload string", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `token ${CANARY}` },
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: `run with ${CANARY}`,
        kind: "execute",
        status: "in_progress",
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        content: [
          { type: "diff", path: "/tmp/x", oldText: `${CANARY}`, newText: `${CANARY} ok` },
        ],
      }),
    );
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "plan",
        entries: [{ content: `use ${CANARY}`, status: "pending", priority: "low" }],
      }),
    );
    emitter.mapSessionUpdate(
      update({ sessionUpdate: "notice", severity: "error", title: `failed: ${CANARY}` }),
    );
    expect(events.length).toBeGreaterThan(4);
    expect(JSON.stringify(events)).not.toContain(CANARY);
    expect(JSON.stringify(events)).toContain(REDACTED);
  });

  it("strips CSI, OSC and other escape sequences and control characters", () => {
    const { emitter, events } = harness();
    const text =
      "\u001b[31mred\u001b[0m " +
      "\u001b]0;window title\u0007after-osc " +
      "\u001b]8;;https://example.test\u001b\\link\u001b]8;;\u001b\\ " +
      "\u0000bell\u0007\u007fend";
    emitter.mapSessionUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    );
    expect(events[0]).toMatchObject({
      type: "assistant_chunk",
      delta: "red after-osc link bellend",
    });
  });

  it("normalizes CRLF and keeps tabs and newlines", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "a\r\nb\tc\rd" },
      }),
    );
    expect(events[0]).toMatchObject({ delta: "a\nb\tc\nd" });
  });

  it("caps assistant deltas at the text cap", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "z".repeat(5000) },
      }),
    );
    const delta = (events[0] as { delta?: string } | undefined)?.delta ?? "";
    expect(delta.length).toBeLessThanOrEqual(ACTIVITY_CAPS.text);
    expect(delta.endsWith("[truncated]")).toBe(true);
  });

  it("caps tool titles and notice messages", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "t".repeat(500),
        kind: "read",
        status: "in_progress",
      }),
    );
    emitter.mapSessionUpdate(
      update({ sessionUpdate: "notice", severity: "warning", title: "w".repeat(5000) }),
    );
    const started = events[0] as { title?: string } | undefined;
    const warning = events[1] as { message?: string } | undefined;
    expect((started?.title ?? "").length).toBeLessThanOrEqual(ACTIVITY_CAPS.title);
    expect((warning?.message ?? "").length).toBeLessThanOrEqual(ACTIVITY_CAPS.message);
  });

  it("caps a diff to the combined oldText+newText budget", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "p".repeat(3000),
            oldText: "z".repeat(12_000),
            newText: "y".repeat(12_000),
          },
        ],
      }),
    );
    const diff = (events[0] as { diff?: { oldText: string | null; newText: string; path: string } })
      .diff;
    expect(diff).toBeDefined();
    if (diff === undefined) throw new Error("expected a diff");
    expect((diff.oldText ?? "").length + diff.newText.length).toBeLessThanOrEqual(
      ACTIVITY_CAPS.diff,
    );
    expect(diff.newText.endsWith("[truncated]")).toBe(true);
    expect(diff.path.length).toBeLessThanOrEqual(ACTIVITY_CAPS.message);
  });

  it("truncates surrogate-safely at any cap", () => {
    const smile = "\u{1F600}";
    const text = `${"a".repeat(9)}${smile}`;
    expect(text.length).toBe(11);
    const cut = truncateSurrogateSafe(text, 10);
    expect(cut).toBe("a".repeat(9));

    const bigger = truncateSurrogateSafe(`${"a".repeat(5000)}${smile}`, ACTIVITY_CAPS.text);
    expect(bigger.length).toBeLessThanOrEqual(ACTIVITY_CAPS.text);
    const last = bigger.charCodeAt(bigger.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  it("caps a failed tool message derived from rawOutput", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "failed",
        rawOutput: "z".repeat(3000),
      }),
    );
    const failed = events[0] as { message?: string } | undefined;
    expect(failed?.message?.length ?? 0).toBeLessThanOrEqual(ACTIVITY_CAPS.message);
  });

  it("clamps oversized values instead of dropping the event", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({
        sessionUpdate: "usage_update",
        used: 1,
        size: 2,
        cost: { amount: 1, currency: "z".repeat(500) },
      }),
    );
    expect((events[0] as { cost?: { currency: string } }).cost?.currency.length).toBeLessThanOrEqual(
      ACTIVITY_CAPS.title,
    );
  });
});
