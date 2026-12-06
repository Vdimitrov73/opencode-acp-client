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
import { toSessionId, toToolCallId } from "../../src/core/types.js";
import { DEFAULT_REDACTION_PATTERNS, REDACTED, SecretRedactor } from "../../src/logging/index.js";
import {
  ACTIVITY_CAPS,
  ActivityEmitter,
  sanitizeActivityText,
  truncateSurrogateSafe,
  type ActivityEvent,
} from "../../src/vibe/index.js";
import { LAYER1_SANITIZED_KEY } from "../../src/vibe/activity.js";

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

/**
 * S1 step 1 (plan 20261206-plugin-perf-fixes): the identifier fields that used
 * to leave layer 1 raw (sessionId, toolCallId, requestId, stopReason, signal)
 * are sanitized here too, so the layer-2 pass becomes idempotent.
 *
 * Failure mode covered: a secret-shaped or escape-carrying identifier reaching
 * the store unsanitized at layer 1, or the new layer-1 pass producing anything
 * other than the value layer 2 used to compute from the raw input (the
 * reference below is exactly that computation, with the layer-2 caps).
 */
describe("layer-1 sanitization: identifier fields", () => {
  const redactor = new SecretRedactor({}, DEFAULT_REDACTION_PATTERNS);

  const HEX = "0123456789abcdef0123456789abcdef";
  const ADVERSARIAL: readonly string[] = [
    "plain-id-1",
    "\u001b[31mred\u001b[0m",
    "\u001b]0;window title\u0007after-osc",
    "\u001b]8;;https://example.test\u001b\\link\u001b]8;;\u001b\\",
    "crlf\r\ncr\rend",
    "\u0000\u0001\u0007\u007f\u0085ctl",
    CANARY,
    "Bearer abc.def.ghi",
    HEX,
    "token=supersecretvalue",
    "a".repeat(300),
    "\u{1F600}".repeat(150),
  ];

  function harnessSink(
    run: (emitter: ActivityEmitter) => void,
  ): { readonly events: ActivityEvent[] } {
    const events: ActivityEvent[] = [];
    const emitter = new ActivityEmitter({
      invocationId: INVOCATION,
      onActivity: (event) => events.push(event),
      redactor,
      now: () => 1,
    });
    run(emitter);
    return { events };
  }

  function withSession(sessionId: string, raw: Record<string, unknown>): SessionUpdateEvent {
    return {
      sessionId: sessionId as SessionUpdateEvent["sessionId"],
      update: raw as unknown as SessionUpdateEvent["update"],
      raw: { sessionId, update: raw } as unknown as SessionUpdateEvent["raw"],
    };
  }

  /** What layer 2 computed from the raw value before layer 1 cleaned these. */
  function layer2Reference(value: string, cap: number): string {
    return sanitizeActivityText(value, cap, redactor);
  }

  it("sanitizes the ACP session id on mapped updates", () => {
    for (const value of ADVERSARIAL) {
      const { events } = harnessSink((emitter) =>
        emitter.mapSessionUpdate(
          withSession(value as SessionUpdateEvent["sessionId"], {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "hi" },
          }),
        ),
      );
      expect(events[0]?.sessionId, value).toBe(layer2Reference(value, ACTIVITY_CAPS.sessionId));
    }
  });

  it("sanitizes the ACP session id on session_created", () => {
    for (const value of ADVERSARIAL) {
      const { events } = harnessSink((emitter) =>
        emitter.sessionCreated({ sessionId: value, cwd: "/tmp/project" }),
      );
      expect(events[0]?.sessionId, value).toBe(layer2Reference(value, ACTIVITY_CAPS.sessionId));
    }
  });

  it("sanitizes tool call ids on tool_started, tool_updated and tool_completed", () => {
    for (const value of ADVERSARIAL) {
      const started = harnessSink((emitter) =>
        emitter.mapSessionUpdate(
          update({
            sessionUpdate: "tool_call",
            toolCallId: value,
            title: "run",
            kind: "execute",
            status: "in_progress",
          }),
        ),
      );
      expect(started.events[0]).toMatchObject({
        toolCallId: layer2Reference(value, ACTIVITY_CAPS.title),
      });

      const updated = harnessSink((emitter) =>
        emitter.mapSessionUpdate(
          update({ sessionUpdate: "tool_call_update", toolCallId: value, status: "completed" }),
        ),
      );
      for (const event of updated.events) {
        expect(event, value).toMatchObject({
          toolCallId: layer2Reference(value, ACTIVITY_CAPS.title),
        });
      }
      expect(updated.events.map((event) => event.type)).toContain("tool_completed");
    }
  });

  it("sanitizes permission request ids, session ids and tool call ids", () => {
    for (const value of ADVERSARIAL) {
      const { events } = harnessSink((emitter) =>
        emitter.permissionEvent({
          type: "request",
          request: {
            id: value,
            sessionId: toSessionId(value),
            toolCall: {
              toolCallId: toToolCallId(value),
              title: "Execute: ls",
              name: "execute",
              kind: "execute",
            },
            options: [],
            dangerous: false,
            receivedAt: 1,
          },
        }),
      );
      expect(events[0]).toMatchObject({
        type: "permission_requested",
        requestId: layer2Reference(value, ACTIVITY_CAPS.title),
        toolCallId: layer2Reference(value, ACTIVITY_CAPS.title),
        sessionId: layer2Reference(value, ACTIVITY_CAPS.sessionId),
      });
    }
  });

  it("sanitizes the stop reason of a completed turn", () => {
    for (const value of ADVERSARIAL) {
      if (value === "cancelled") continue;
      const { events } = harnessSink((emitter) => emitter.settleCompleted(value));
      expect(events.at(-1)).toMatchObject({
        type: "completed",
        stopReason: layer2Reference(value, ACTIVITY_CAPS.title),
      });
    }
  });

  it("sanitizes the process signal", () => {
    for (const value of ADVERSARIAL) {
      const { events } = harnessSink((emitter) =>
        emitter.processExited({ code: 1, signal: value, intentional: false }),
      );
      expect(events[0]).toMatchObject({
        type: "process_exited",
        code: 1,
        signal: layer2Reference(value, ACTIVITY_CAPS.title),
      });
    }
  });

  it("leaves benign identifiers byte-identical", () => {
    const { events } = harnessSink((emitter) => {
      emitter.sessionCreated({ sessionId: "sess-1", cwd: "/tmp/project" });
      emitter.mapSessionUpdate(update({ sessionUpdate: "tool_call", toolCallId: "tc-1" }));
      emitter.settleCompleted("end_turn");
    });
    expect(events.map((event) => (event as { sessionId?: string }).sessionId)).toEqual([
      "sess-1",
      SESSION,
      "sess-1",
    ]);
    expect(events[1]).toMatchObject({ type: "tool_started", toolCallId: "tc-1" });
    expect(events[2]).toMatchObject({ type: "completed", stopReason: "end_turn" });
  });
});

/**
 * S1 step 2 (plan 20261206-plugin-perf-fixes): the layer-1 trust marker.
 *
 * Failure mode covered: the marker leaking into a serialized payload, or being
 * copyable by spread/assign, which would let an event that never passed layer 1
 * be trusted by layer 2.
 */
describe("layer-1 trust marker", () => {
  const MARKER = Symbol.for(LAYER1_SANITIZED_KEY);

  it("marks every emitted event with a non-enumerable symbol", () => {
    const { emitter, events } = harness();
    emitter.invocationStarted();
    emitter.sessionCreated({ sessionId: "sess-1", cwd: "/tmp/project" });
    emitter.mapSessionUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }),
    );
    emitter.settleCompleted("end_turn");

    // invocation_started, session_created, the chunk, the flushed text, completed.
    expect(events.length).toBe(5);
    for (const event of events) {
      const descriptor = Object.getOwnPropertyDescriptor(event, MARKER);
      expect(descriptor?.value).toBe(Symbol.for(`${LAYER1_SANITIZED_KEY}.token`));
      expect(descriptor?.enumerable).toBe(false);
      expect(Object.keys(event)).not.toContain(String(MARKER));
      expect(JSON.stringify(event)).not.toContain("layer1-sanitized");
    }
  });

  it("does not survive a spread, assign or JSON round trip", () => {
    const { emitter, events } = harness();
    emitter.invocationStarted();
    const event = events[0];
    if (event === undefined) throw new Error("expected an event");

    expect(Object.getOwnPropertyDescriptor({ ...event }, MARKER)).toBeUndefined();
    expect(Object.getOwnPropertySymbols(Object.assign({}, event))).toEqual([]);
    expect(Object.getOwnPropertyDescriptor(JSON.parse(JSON.stringify(event)), MARKER)).toBeUndefined();
    // The source event keeps its marker.
    expect(Object.getOwnPropertyDescriptor(event, MARKER)?.value).toBe(
      Symbol.for(`${LAYER1_SANITIZED_KEY}.token`),
    );
  });
});

/**
 * P07 finding F1 (plan 20261206-plugin-perf-fixes, task P08): a secret split
 * across two assistant chunks.
 *
 * Failure mode covered: every delta is sanitized on its own, so "sk-" and
 * "abcdefgh12" both pass layer 1 untouched while their concatenation is an
 * `sk-` key. The layer-2 fast path trusts layer-1 output, so without a
 * re-sanitize of the join the reassembled secret reaches the RPC broadcast
 * inside `assistant_completed.text`, which is exactly what the pre-plan
 * double-sanitize path used to redact.
 */
describe("layer-1 sanitization: cross-chunk reassembly", () => {
  const ENV_SECRET = "envsecretvalue";
  const redactor = new SecretRedactor({ MY_TOKEN: ENV_SECRET }, DEFAULT_REDACTION_PATTERNS);

  interface Split {
    readonly label: string;
    readonly parts: readonly string[];
  }

  /** Each part is benign alone; only the join is secret-shaped. */
  const SPLITS: readonly Split[] = [
    { label: "sk-key", parts: ["sk-", "abcdefgh12"] },
    { label: "bearer", parts: ["Bearer ", "abc.def.ghi"] },
    { label: "env-secret", parts: ["envsec", "retvalue"] },
    { label: "hex", parts: ["0123456789abcdef", "0123456789abcdef"] },
  ];

  function run(parts: readonly string[]): ActivityEvent[] {
    const events: ActivityEvent[] = [];
    const emitter = new ActivityEmitter({
      invocationId: INVOCATION,
      onActivity: (event) => events.push(event),
      redactor,
      now: () => 1,
    });
    for (const part of parts) {
      emitter.mapSessionUpdate(
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: part },
        }),
      );
    }
    // Settles the turn, which flushes the buffered assistant text.
    emitter.settleCompleted("end_turn");
    return events;
  }

  function completedText(events: readonly ActivityEvent[]): string {
    const completed = events.find((event) => event.type === "assistant_completed");
    if (completed === undefined || completed.type !== "assistant_completed") {
      throw new Error("expected an assistant_completed event");
    }
    return completed.text;
  }

  function streamedText(events: readonly ActivityEvent[]): string {
    return events
      .filter(
        (event): event is ActivityEvent & { readonly type: "assistant_chunk" } =>
          event.type === "assistant_chunk",
      )
      .map((event) => event.delta)
      .join("");
  }

  it("re-sanitizes the joined text of an event boundary split secret", () => {
    for (const split of SPLITS) {
      const joined = split.parts.join("");
      const events = run(split.parts);

      // The per-chunk pass cannot see the secret, so the input really is dirty.
      expect(streamedText(events), split.label).toBe(joined);

      const text = completedText(events);
      // Byte-identical to the pre-plan layer-2 full pass over the same join.
      expect(text, split.label).toBe(
        sanitizeActivityText(joined, ACTIVITY_CAPS.text, redactor),
      );
      expect(text, split.label).not.toContain(joined);
      expect(text, split.label).toContain(REDACTED);
    }
  });

  it("leaves a non-secret split byte-identical", () => {
    const events = run(["hello ", "wor", "ld"]);
    expect(streamedText(events)).toBe("hello world");
    expect(completedText(events)).toBe("hello world");
  });

  it("keeps the reassembled text inside the text cap", () => {
    const events = run(["a".repeat(3_000), "b".repeat(3_000)]);
    expect(completedText(events).length).toBeLessThanOrEqual(ACTIVITY_CAPS.text);
  });
});
