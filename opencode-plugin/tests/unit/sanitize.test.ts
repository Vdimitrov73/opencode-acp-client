import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "opencode-acp-client/vibe";
import {
  LAYER2_CAPS,
  SecretRedactor,
  sanitizeActivityEvent,
  sanitizeActivityText,
  truncateSurrogateSafe,
} from "../../src/activity/sanitize.js";

const CANARY = "sk-testcanary1234567890abcdef";

function base(invocationId = "inv_1"): { invocationId: string; at: number } {
  return { invocationId, at: 1 };
}

function delta(text: string): ActivityEvent {
  return { ...base(), type: "assistant_chunk", delta: text };
}

function message(text: string): ActivityEvent {
  return { ...base(), type: "warning", message: text };
}

describe("layer-2 sanitize: redaction", () => {
  it("redacts sk- keys, token= values, Bearer tokens and long hex blobs", () => {
    const dirty =
      `key ${CANARY} token=supersecretvalue Bearer abc.def.ghi ` +
      "0123456789abcdef0123456789abcdef";
    const clean = sanitizeActivityEvent(delta(dirty));

    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean.delta).not.toContain(CANARY);
    expect(clean.delta).not.toContain("supersecretvalue");
    expect(clean.delta).not.toContain("abc.def.ghi");
    expect(clean.delta).not.toContain("0123456789abcdef0123456789abcdef");
    expect(clean.delta).toContain("[redacted]");
  });

  it("redacts the literal value of a sensitive-looking env var via the facade redactor", () => {
    const redactor = new SecretRedactor({ CUSTOM_TOKEN: "envsecretvalue" });
    const clean = sanitizeActivityEvent(message("found envsecretvalue here"), {
      redactor,
    });

    if (clean.type !== "warning") throw new Error("wrong variant");
    expect(clean.message).not.toContain("envsecretvalue");
    expect(clean.message).toContain("[redacted]");
  });

  it("redacts every string field of a tool diff and the permission title", () => {
    const diff = sanitizeActivityEvent({
      ...base(),
      type: "tool_updated",
      toolCallId: "tc_1",
      path: `src/${CANARY}.ts`,
      diff: {
        path: `src/${CANARY}.ts`,
        oldText: `old ${CANARY}`,
        newText: `new ${CANARY}`,
        added: 1,
        removed: 1,
      },
    });
    if (diff.type !== "tool_updated" || diff.diff === undefined) {
      throw new Error("wrong variant");
    }
    expect(diff.diff.path).not.toContain(CANARY);
    expect(diff.diff.oldText).not.toContain(CANARY);
    expect(diff.diff.newText).not.toContain(CANARY);

    const permission = sanitizeActivityEvent({
      ...base(),
      type: "permission_requested",
      requestId: "req_1",
      toolCallId: "tc_2",
      title: `Execute: ${CANARY}`,
      kind: "execute",
    });
    if (permission.type !== "permission_requested") throw new Error("wrong variant");
    expect(permission.title).not.toContain(CANARY);
  });
});

describe("layer-2 sanitize: escape and control stripping", () => {
  it("strips CSI, OSC and C0 control characters but keeps newlines", () => {
    const dirty =
      "\u001B[31mred\u001B[0m \u001B]0;title\u0007\nline\u0001two\tend";
    const clean = sanitizeActivityText(dirty, LAYER2_CAPS.text);

    expect(clean).not.toContain("\u001B");
    expect(clean).not.toContain("\u0007");
    expect(clean).not.toContain("\u0001");
    expect(clean).toContain("red");
    expect(clean).toContain("\nline");
    expect(clean).toContain("\t");
  });

  it("normalizes CRLF and lone CR to LF", () => {
    expect(sanitizeActivityText("a\r\nb\rc", 100)).toBe("a\nb\nc");
  });

  it("sanitizes session ids and cwd from the agent", () => {
    const clean = sanitizeActivityEvent({
      ...base(),
      type: "session_created",
      sessionId: "ses\u001B[31m-1",
      cwd: "/tmp/\u001B]0;x\u0007project",
    });
    if (clean.type !== "session_created") throw new Error("wrong variant");
    expect(clean.sessionId).toBe("ses-1");
    expect(clean.cwd).toBe("/tmp/project");
  });
});

describe("layer-2 sanitize: caps", () => {
  it("caps text fields at 4000 with an explicit marker", () => {
    expect(LAYER2_CAPS.text).toBe(4_000);
    const clean = sanitizeActivityEvent(delta("x".repeat(9_000)));
    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean.delta.length).toBeLessThanOrEqual(4_000);
    expect(clean.delta.endsWith("[truncated]")).toBe(true);

    const completed = sanitizeActivityEvent({
      ...base(),
      type: "assistant_completed",
      text: "y".repeat(9_000),
    });
    if (completed.type !== "assistant_completed") throw new Error("wrong variant");
    expect(completed.text.length).toBeLessThanOrEqual(4_000);
  });

  it("caps title fields at 200 and messages at 1000", () => {
    expect(LAYER2_CAPS.title).toBe(200);
    expect(LAYER2_CAPS.message).toBe(1_000);

    const tool = sanitizeActivityEvent({
      ...base(),
      type: "tool_started",
      toolCallId: "tc_1",
      title: "t".repeat(500),
      kind: "other",
      status: "pending",
    });
    if (tool.type !== "tool_started") throw new Error("wrong variant");
    expect(tool.title.length).toBeLessThanOrEqual(200);

    const warning = sanitizeActivityEvent(message("m".repeat(5_000)));
    if (warning.type !== "warning") throw new Error("wrong variant");
    expect(warning.message.length).toBeLessThanOrEqual(1_000);
  });

  it("caps the diff oldText+newText combination at 20000", () => {
    const clean = sanitizeActivityEvent({
      ...base(),
      type: "tool_updated",
      toolCallId: "tc_1",
      diff: {
        path: "src/a.ts",
        oldText: "a".repeat(15_000),
        newText: "b".repeat(15_000),
        added: 1,
        removed: 1,
      },
    });
    if (clean.type !== "tool_updated" || clean.diff === undefined) {
      throw new Error("wrong variant");
    }
    const combined =
      (clean.diff.oldText?.length ?? 0) + clean.diff.newText.length;
    expect(combined).toBeLessThanOrEqual(20_000);
  });

  it("caps plan updates at 100 entries of 500 chars", () => {
    const entries = Array.from({ length: 150 }, (_, index) => ({
      content: `entry-${index}-${"c".repeat(800)}`,
      status: "pending" as const,
      priority: "medium" as const,
    }));
    const clean = sanitizeActivityEvent({
      ...base(),
      type: "plan_updated",
      entries,
    });
    if (clean.type !== "plan_updated") throw new Error("wrong variant");
    expect(clean.entries).toHaveLength(100);
    for (const entry of clean.entries) {
      expect(entry.content.length).toBeLessThanOrEqual(500);
    }
  });

  it("never splits a surrogate pair at the cut point", () => {
    const text = `${"a".repeat(3_990)}\u{1F600}\u{1F600}`;
    const truncated = truncateSurrogateSafe(text, 4_000);
    expect(truncated.length).toBeLessThanOrEqual(4_000);
    const last = truncated.charCodeAt(truncated.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);

    const clean = sanitizeActivityEvent(delta(text));
    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean.delta).not.toContain("\uFFFD");
  });

  it("drops unknown properties and normalizes enums and numbers", () => {
    const injected = {
      ...delta("ok"),
      thoughtText: "never",
      extra: { nested: true },
    } as ActivityEvent;
    const clean = sanitizeActivityEvent(injected);
    if (clean.type !== "assistant_chunk") throw new Error("wrong variant");
    expect(clean).not.toHaveProperty("thoughtText");
    expect(clean).not.toHaveProperty("extra");

    const reasoning = sanitizeActivityEvent({
      ...base(),
      type: "reasoning_activity",
      active: true,
      thoughtText: "never",
    } as ActivityEvent);
    expect(reasoning).toEqual({
      invocationId: "inv_1",
      at: 1,
      type: "reasoning_activity",
      active: true,
    });

    const tool = sanitizeActivityEvent({
      ...base(),
      type: "tool_started",
      toolCallId: "tc_1",
      title: "Run",
      kind: "other",
      status: "made-up",
    } as ActivityEvent);
    if (tool.type !== "tool_started") throw new Error("wrong variant");
    expect(tool.status).toBe("pending");

    const plan = sanitizeActivityEvent({
      ...base(),
      type: "plan_updated",
      entries: [
        { content: "a", status: "weird", priority: "urgent" },
      ],
    } as ActivityEvent);
    if (plan.type !== "plan_updated") throw new Error("wrong variant");
    expect(plan.entries[0]).toEqual({
      content: "a",
      status: "pending",
      priority: "medium",
    });

    const usage = sanitizeActivityEvent({
      ...base(),
      type: "usage_updated",
      contextUsed: Number.NaN,
      contextSize: -5,
      cost: null,
    });
    if (usage.type !== "usage_updated") throw new Error("wrong variant");
    expect(usage.contextUsed).toBe(0);
    expect(usage.contextSize).toBe(0);
    expect(usage.cost).toBeNull();
  });
});

describe("layer-2 sanitize: totality", () => {
  const samples: ActivityEvent[] = [
    { ...base(), type: "invocation_started" },
    { ...base(), type: "process_started", pid: 42 },
    {
      ...base(),
      type: "acp_initialized",
      protocolVersion: 1,
      agentName: "vibe-acp",
      agentVersion: "3.1.2",
    },
    { ...base(), type: "session_created", sessionId: "ses_1", cwd: "/tmp/p" },
    { ...base(), type: "prompt_submitted" },
    { ...base(), type: "completed", stopReason: "end_turn" },
    { ...base(), type: "cancelled" },
    { ...base(), type: "failed", message: "boom" },
    { ...base(), type: "process_exited", code: 0, signal: null, intentional: true },
    { ...base(), type: "assistant_chunk", delta: "hi" },
    { ...base(), type: "assistant_completed", text: "hi" },
    { ...base(), type: "reasoning_activity", active: false },
    {
      ...base(),
      type: "plan_updated",
      entries: [{ content: "a", status: "completed", priority: "high" }],
    },
    {
      ...base(),
      type: "tool_started",
      toolCallId: "tc_1",
      title: "Read",
      kind: "read",
      status: "in_progress",
    },
    { ...base(), type: "tool_updated", toolCallId: "tc_1", status: "completed" },
    { ...base(), type: "tool_completed", toolCallId: "tc_1" },
    { ...base(), type: "tool_failed", toolCallId: "tc_1", message: "no" },
    {
      ...base(),
      type: "permission_requested",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "permission_approved",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "permission_rejected",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "permission_timed_out",
      requestId: "r",
      toolCallId: "tc",
      title: "t",
      kind: "execute",
    },
    {
      ...base(),
      type: "usage_updated",
      contextUsed: 10,
      contextSize: 100,
      cost: { amount: 0.1, currency: "USD" },
    },
    { ...base(), type: "retrying", attempt: 2, message: "again" },
    { ...base(), type: "warning", message: "w" },
    { ...base(), type: "error", message: "e" },
  ];

  it("covers all 25 types and preserves each type plus the base fields", () => {
    expect(new Set(samples.map((event) => event.type)).size).toBe(25);
    for (const sample of samples) {
      const clean = sanitizeActivityEvent(sample);
      expect(clean.type).toBe(sample.type);
      expect(clean.invocationId).toBe("inv_1");
      expect(clean.at).toBe(1);
    }
  });
});
