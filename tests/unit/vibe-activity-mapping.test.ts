/**
 * TOTAL SessionUpdate -> ActivityEvent mapping (plan 20261125-vibe-live-activity,
 * w3-core-activity; research/acp-mapping.md section 2).
 *
 * Failure modes covered: an SDK variant silently dropped instead of mapped or
 * explicitly ignored; tool diff/metadata loss; plan entries rendered raw;
 * usage/cost shape drift; notice and compaction severity mapping.
 */

import { describe, expect, it, vi } from "vitest";
import type { SessionUpdateEvent } from "../../src/acp/index.js";
import { SecretRedactor } from "../../src/logging/index.js";
import {
  ACTIVITY_CAPS,
  ActivityEmitter,
  truncateSurrogateSafe,
  type ActivityEvent,
  type ActivityToolDiff,
} from "../../src/vibe/index.js";
import { hashText } from "../../src/state/segments.js";

// Instrumentation for "no Myers diff on an unchanged pair" (plan
// 20261206-plugin-perf-fixes, S3): every diffLines call in this file's module
// graph is counted, so a skip is proven instead of assumed.
const diffLineCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock("diff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("diff")>();
  return {
    ...actual,
    diffLines: (...args: Parameters<typeof actual.diffLines>) => {
      diffLineCalls.count += 1;
      return actual.diffLines(...args);
    },
  };
});

/**
 * Same length, different content, identical 32-bit FNV-1a hash (see the same
 * fixture in tests/unit/state.test.ts). A hash match must never skip counting.
 */
const HASH_COLLISION_OLD = "const value = yA_S";
const HASH_COLLISION_NEW = "const value = Acka";

const INVOCATION = "inv-mapping-1";
const SESSION = "sess-mapping-1";
const NOW = 1_700_000_000_000;

function update(raw: Record<string, unknown>): SessionUpdateEvent {
  return {
    sessionId: SESSION,
    update: raw as unknown as SessionUpdateEvent["update"],
    raw: { sessionId: SESSION, update: raw } as unknown as SessionUpdateEvent["raw"],
  };
}

function harness(): {
  readonly emitter: ActivityEmitter;
  readonly events: ActivityEvent[];
  readonly feed: (raw: Record<string, unknown>) => void;
} {
  const events: ActivityEvent[] = [];
  const emitter = new ActivityEmitter({
    invocationId: INVOCATION,
    onActivity: (event) => events.push(event),
    redactor: new SecretRedactor({}, []),
    now: () => NOW,
  });
  return {
    emitter,
    events,
    feed: (raw) => emitter.mapSessionUpdate(update(raw)),
  };
}

function types(events: readonly ActivityEvent[]): string[] {
  return events.map((event) => event.type);
}

describe("SessionUpdate -> ActivityEvent mapping", () => {
  it("stamps every event with the invocation id and clock", () => {
    const { emitter, events } = harness();
    emitter.mapSessionUpdate(
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }),
    );
    expect(events).toEqual([
      {
        invocationId: INVOCATION,
        at: NOW,
        sessionId: SESSION,
        type: "assistant_chunk",
        delta: "hi",
      },
    ]);
  });

  it("maps agent_message_chunk text and ignores non-text content blocks", () => {
    const { events, feed } = harness();
    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
    feed({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "AAAA", mimeType: "image/png" },
    });
    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
    expect(types(events)).toEqual(["assistant_chunk"]);
    expect(events[0]).toMatchObject({ delta: "hello" });
  });

  it("maps agent_thought_chunk to a text-less reasoning marker only", () => {
    const { events, feed } = harness();
    feed({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "private reasoning" },
      messageId: "m-1",
    });
    // Consecutive thought chunks collapse into one indicator.
    feed({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "more" } });
    expect(events).toEqual([
      {
        invocationId: INVOCATION,
        at: NOW,
        sessionId: SESSION,
        type: "reasoning_activity",
        active: true,
      },
    ]);
  });

  it("maps tool_call with defaults for missing title/kind/status", () => {
    const { events, feed } = harness();
    feed({ sessionUpdate: "tool_call", toolCallId: "tc-1" });
    feed({
      sessionUpdate: "tool_call",
      toolCallId: "tc-2",
      title: "Edit src/a.ts",
      kind: "edit",
      status: "in_progress",
    });
    expect(events[0]).toMatchObject({
      type: "tool_started",
      toolCallId: "tc-1",
      title: "Tool call",
      kind: "other",
      status: "pending",
    });
    expect(events[1]).toMatchObject({
      type: "tool_started",
      toolCallId: "tc-2",
      title: "Edit src/a.ts",
      kind: "edit",
      status: "in_progress",
    });
  });

  it("maps tool_call_update by status, keeping diffs on tool_updated", () => {
    const { events, feed } = harness();
    feed({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "in_progress" });
    feed({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "Updated file." } },
        {
          type: "diff",
          path: "/tmp/project/src/a.ts",
          oldText: "const value = 1;\n",
          newText: "const value = 2;\n",
        },
        { type: "terminal", terminalId: "term-1" },
        { type: "session", sessionId: "sess-other" },
      ],
    });
    expect(types(events)).toEqual(["tool_updated", "tool_updated", "tool_completed"]);
    expect(events[0]).toMatchObject({ type: "tool_updated", status: "in_progress" });
    expect(events[1]).toMatchObject({
      type: "tool_updated",
      status: "completed",
      path: "/tmp/project/src/a.ts",
      diff: {
        path: "/tmp/project/src/a.ts",
        oldText: "const value = 1;\n",
        newText: "const value = 2;\n",
        added: 1,
        removed: 1,
      },
    });
  });

  it("falls back to the first location path when no diff is present", () => {
    const { events, feed } = harness();
    feed({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      title: "Read file",
      locations: [{ path: "/tmp/project/README.md" }],
    });
    expect(events).toEqual([
      expect.objectContaining({
        type: "tool_updated",
        toolCallId: "tc-1",
        title: "Read file",
        path: "/tmp/project/README.md",
      }),
    ]);
  });

  it("maps a failed tool update with the content text as the failure message", () => {
    const { events, feed } = harness();
    feed({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-9",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "permission denied" } }],
    });
    expect(types(events)).toEqual(["tool_failed"]);
    expect(events[0]).toMatchObject({
      type: "tool_failed",
      toolCallId: "tc-9",
      message: "permission denied",
    });
  });

  it("maps plan, plan_update items and plan_removed; ignores markdown plans", () => {
    const { events, feed } = harness();
    feed({
      sessionUpdate: "plan",
      entries: [
        { content: "Inspect", status: "completed", priority: "high" },
        { content: "Edit", status: "in_progress", priority: "medium" },
        { content: "Test", status: "pending", priority: "low" },
      ],
    });
    feed({
      sessionUpdate: "plan",
      entries: [{ content: "unknown values", status: "weird", priority: "urgent" }],
    });
    feed({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "plan-1",
        entries: [{ content: "Updated", status: "in_progress", priority: "high" }],
      },
    });
    feed({
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "plan-2", content: "# Plan" },
    });
    feed({ sessionUpdate: "plan_removed", planId: "plan-1" });
    expect(types(events)).toEqual(["plan_updated", "plan_updated", "plan_updated", "plan_updated"]);
    expect(events[0]).toMatchObject({
      entries: [
        { content: "Inspect", status: "completed", priority: "high" },
        { content: "Edit", status: "in_progress", priority: "medium" },
        { content: "Test", status: "pending", priority: "low" },
      ],
    });
    expect(events[1]).toMatchObject({
      entries: [{ content: "unknown values", status: "pending", priority: "medium" }],
    });
    expect(events[3]).toMatchObject({ entries: [] });
  });

  it("maps usage_update with and without cost", () => {
    const { events, feed } = harness();
    feed({ sessionUpdate: "usage_update", used: 1200, size: 200000 });
    feed({
      sessionUpdate: "usage_update",
      used: 1300,
      size: 200000,
      cost: { amount: 0.25, currency: "USD" },
    });
    expect(events[0]).toMatchObject({
      type: "usage_updated",
      contextUsed: 1200,
      contextSize: 200000,
      cost: null,
    });
    expect(events[1]).toMatchObject({
      type: "usage_updated",
      cost: { amount: 0.25, currency: "USD" },
    });
  });

  it("maps notice severities and drops info notices", () => {
    const { events, feed } = harness();
    feed({ sessionUpdate: "notice", severity: "error", title: "Broken", description: "it failed" });
    feed({ sessionUpdate: "notice", severity: "warning", title: "Careful" });
    feed({ sessionUpdate: "notice", severity: "info", title: "FYI" });
    feed({ sessionUpdate: "notice", severity: "custom", title: "Other" });
    expect(types(events)).toEqual(["error", "warning"]);
    expect(events[0]).toMatchObject({ message: "Broken: it failed" });
    expect(events[1]).toMatchObject({ message: "Careful" });
  });

  it("maps compaction failures/cancellations and drops other statuses", () => {
    const { events, feed } = harness();
    feed({
      sessionUpdate: "compaction_update",
      compactionId: "c-1",
      status: "failed",
      error: "summary failed",
    });
    feed({ sessionUpdate: "compaction_update", compactionId: "c-1", status: "failed" });
    feed({ sessionUpdate: "compaction_update", compactionId: "c-2", status: "cancelled" });
    feed({ sessionUpdate: "compaction_update", compactionId: "c-3", status: "in_progress" });
    feed({ sessionUpdate: "compaction_update", compactionId: "c-4", status: "completed" });
    expect(types(events)).toEqual(["error", "error", "warning"]);
    expect(events[0]).toMatchObject({ message: "summary failed" });
    expect(events[1]).toMatchObject({ message: "Context compaction: failed" });
    expect(events[2]).toMatchObject({ message: "Context compaction: cancelled" });
  });

  it("ignores every non-activity variant and unknown tags", () => {
    const { events, feed } = harness();
    for (const raw of [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "prompt echo" } },
      { sessionUpdate: "available_commands_update", availableCommands: [] },
      { sessionUpdate: "current_mode_update", currentModeId: "code" },
      { sessionUpdate: "config_option_update", configOptions: [] },
      { sessionUpdate: "session_info_update", title: "Renamed" },
      {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "c-1",
        content: { type: "text", text: "summary text" },
      },
      { sessionUpdate: "subagent_update", sessionId: "sess-child" },
      { sessionUpdate: "session_message", content: [{ type: "text", text: "inter-session" }] },
      {
        sessionUpdate: "session_message_chunk",
        messageId: "m-1",
        content: { type: "text", text: "inter-session chunk" },
      },
      { sessionUpdate: "fake_unknown_update", payload: true },
    ]) {
      feed(raw);
    }
    expect(events).toEqual([]);
  });

  it("keeps a total mapping for all 19 SDK v1 variants", () => {
    // Each row is one SDK variant; `undefined` means explicitly IGNORED.
    const rows: ReadonlyArray<readonly [string, Record<string, unknown>, string[]]> = [
      ["user_message_chunk", { content: { type: "text", text: "x" } }, []],
      ["agent_message_chunk", { content: { type: "text", text: "x" } }, ["assistant_chunk"]],
      ["agent_thought_chunk", { content: { type: "text", text: "x" } }, ["reasoning_activity"]],
      ["tool_call", { toolCallId: "tc", title: "t", kind: "read", status: "pending" }, ["tool_started"]],
      [
        "tool_call_update",
        { toolCallId: "tc", status: "completed" },
        ["tool_completed"],
      ],
      ["plan", { entries: [{ content: "a", status: "pending", priority: "low" }] }, ["plan_updated"]],
      [
        "plan_update",
        { plan: { type: "items", planId: "p", entries: [] } },
        ["plan_updated"],
      ],
      ["plan_removed", { planId: "p" }, ["plan_updated"]],
      ["available_commands_update", { availableCommands: [] }, []],
      ["current_mode_update", { currentModeId: "code" }, []],
      ["config_option_update", { configOptions: [] }, []],
      ["session_info_update", { title: "x" }, []],
      ["usage_update", { used: 1, size: 2 }, ["usage_updated"]],
      ["notice", { severity: "error", title: "x" }, ["error"]],
      ["compaction_update", { compactionId: "c", status: "failed" }, ["error"]],
      ["compaction_summary_chunk", { compactionId: "c", content: { type: "text", text: "x" } }, []],
      ["subagent_update", { sessionId: "s" }, []],
      ["session_message", { content: [] }, []],
      ["session_message_chunk", { content: { type: "text", text: "x" } }, []],
    ];
    expect(rows).toHaveLength(19);
    for (const [tag, payload, expected] of rows) {
      const { events, feed } = harness();
      feed({ sessionUpdate: tag, ...payload });
      expect(types(events), tag).toEqual(expected);
    }
  });

  it("caps plan entries and plan entry content", () => {
    const { events, feed } = harness();
    const entries = Array.from({ length: 150 }, (_value, index) => ({
      content: `${index}-${"z".repeat(600)}`,
      status: "pending",
      priority: "low",
    }));
    feed({ sessionUpdate: "plan", entries });
    const plan = events[0];
    expect(plan?.type).toBe("plan_updated");
    if (plan?.type !== "plan_updated") throw new Error("expected plan_updated");
    expect(plan.entries).toHaveLength(ACTIVITY_CAPS.planEntries);
    for (const entry of plan.entries) {
      expect(entry.content.length).toBeLessThanOrEqual(ACTIVITY_CAPS.planEntryChars);
    }
  });

  it("drops session updates once the emitter is terminal", () => {
    const { emitter, events, feed } = harness();
    emitter.promptSubmitted();
    emitter.settleCompleted("end_turn");
    const before = events.length;
    feed({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } });
    feed({ sessionUpdate: "usage_update", used: 1, size: 2 });
    expect(events).toHaveLength(before);
  });
});

function manyLines(count: number): string {
  const parts: string[] = [];
  for (let index = 0; index < count; index += 1) {
    parts.push(`export const value${index} = ${index};`);
  }
  return `${parts.join("\n")}\n`;
}

function diffOf(events: readonly ActivityEvent[], index = 0): ActivityToolDiff {
  const mapped = events.filter((event) => event.type === "tool_updated");
  const event = mapped[index];
  if (event === undefined || event.diff === null || event.diff === undefined) {
    throw new Error("expected a mapped diff");
  }
  return event.diff;
}

function feedDiff(
  feed: (raw: Record<string, unknown>) => void,
  toolCallId: string,
  oldText: string | null,
  newText: string,
): void {
  feed({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "in_progress",
    content: [{ type: "diff", path: "/tmp/project/src/seq.ts", oldText, newText }],
  });
}

describe("tool diff counting (S3)", () => {
  it("skips the Myers diff for an unchanged cumulative update", () => {
    const text = manyLines(200);
    const { events, feed } = harness();
    diffLineCalls.count = 0;
    feedDiff(feed, "tc-diff", text, text);

    expect(diffOf(events)).toMatchObject({ added: 0, removed: 0, newText: text });
    expect(diffLineCalls.count).toBe(0);
  });

  it("counts a same-length changed update instead of trusting the length", () => {
    const { events, feed } = harness();
    diffLineCalls.count = 0;
    feedDiff(feed, "tc-diff", "export const a = 1;\n", "export const a = 2;\n");

    expect(diffOf(events)).toMatchObject({ added: 1, removed: 1 });
    expect(diffLineCalls.count).toBe(1);
  });

  it("counts a hash-colliding update exactly instead of skipping on the hash", () => {
    expect(HASH_COLLISION_OLD).not.toBe(HASH_COLLISION_NEW);
    expect(HASH_COLLISION_OLD.length).toBe(HASH_COLLISION_NEW.length);
    expect(hashText(HASH_COLLISION_OLD)).toBe(hashText(HASH_COLLISION_NEW));

    const { events, feed } = harness();
    diffLineCalls.count = 0;
    feedDiff(feed, "tc-diff", `${HASH_COLLISION_OLD};\n`, `${HASH_COLLISION_NEW};\n`);

    expect(diffOf(events)).toMatchObject({ added: 1, removed: 1 });
    expect(diffLineCalls.count).toBe(1);
  });

  it("caps the diff sides before counting the lines", () => {
    const raw = manyLines(4000);
    const capped = truncateSurrogateSafe(raw, ACTIVITY_CAPS.diff);
    const { events, feed } = harness();
    feedDiff(feed, "tc-diff", null, raw);

    // The old behaviour counted all 4000 lines; the counts now follow the
    // capped text, and the rendered text is the same capped string.
    const diff = diffOf(events);
    expect(diff.newText).toBe(capped);
    expect(diff.added).toBe(capped.split("\n").length);
    expect(diff.added).toBeLessThan(raw.split("\n").length);
    expect(diff.removed).toBe(0);
  });

  it("reports 0/0 when the capped sides are identical but the raw texts differ", () => {
    // Difference only past the cap: the rendered pair is identical, so the
    // counts follow the capped text and the Myers diff is skipped.
    const before = `${manyLines(4000).trimEnd()}\nexport const tail = 1;\n`;
    const after = `${manyLines(4000).trimEnd()}\nexport const tail = 2;\n`;
    expect(before).not.toBe(after);
    expect(truncateSurrogateSafe(before, ACTIVITY_CAPS.diff)).toBe(
      truncateSurrogateSafe(after, ACTIVITY_CAPS.diff),
    );

    const { events, feed } = harness();
    diffLineCalls.count = 0;
    feedDiff(feed, "tc-diff", before, after);
    expect(diffOf(events)).toMatchObject({ added: 0, removed: 0 });
    expect(diffLineCalls.count).toBe(0);
  });

  it("keeps rendered diff output identical across a cumulative update sequence", () => {
    const { events, feed } = harness();
    const steps: ReadonlyArray<{ oldText: string | null; newText: string }> = [
      { oldText: null, newText: "export const a = 1;\n" },
      { oldText: "export const a = 1;\n", newText: "export const a = 1;\nexport const b = 2;\n" },
      // A re-sent unchanged pair: same text on both sides.
      {
        oldText: "export const a = 1;\nexport const b = 2;\n",
        newText: "export const a = 1;\nexport const b = 2;\n",
      },
      {
        oldText: "export const a = 1;\nexport const b = 2;\n",
        newText: "export const a = 1;\nexport const b = 3;\n",
      },
    ];
    for (const step of steps) feedDiff(feed, "tc-seq", step.oldText, step.newText);

    expect(events.filter((event) => event.type === "tool_updated")).toHaveLength(steps.length);
    expect(steps.map((_step, index) => diffOf(events, index))).toEqual([
      {
        path: "/tmp/project/src/seq.ts",
        oldText: null,
        // Creation counts the trailing empty line: unchanged from before S3.
        newText: "export const a = 1;\n",
        added: 2,
        removed: 0,
      },
      {
        path: "/tmp/project/src/seq.ts",
        oldText: "export const a = 1;\n",
        newText: "export const a = 1;\nexport const b = 2;\n",
        added: 1,
        removed: 0,
      },
      {
        path: "/tmp/project/src/seq.ts",
        oldText: "export const a = 1;\nexport const b = 2;\n",
        newText: "export const a = 1;\nexport const b = 2;\n",
        added: 0,
        removed: 0,
      },
      {
        path: "/tmp/project/src/seq.ts",
        oldText: "export const a = 1;\nexport const b = 2;\n",
        newText: "export const a = 1;\nexport const b = 3;\n",
        added: 1,
        removed: 1,
      },
    ]);
  });
});
