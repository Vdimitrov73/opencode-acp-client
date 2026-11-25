import { describe, expect, it } from "vitest";
import type { PromptResult, SessionUpdateEvent } from "opencode-acp-client/vibe";
import {
  createRunLog,
  formatFailure,
  formatResult,
  MAX_REPORT_CHARS,
  statusFromResult,
  type RunSnapshot,
} from "../../src/result.js";

function result(overrides: Partial<PromptResult> = {}): PromptResult {
  return {
    stopReason: "end_turn",
    durationMs: 12,
    ...overrides,
  } as PromptResult;
}

const EMPTY: RunSnapshot = {
  assistantText: "",
  toolCalls: [],
  diffs: [],
  plan: [],
  usage: null,
  issues: [],
};

function event(update: Record<string, unknown>): SessionUpdateEvent {
  return { sessionId: "sess-1", update } as unknown as SessionUpdateEvent;
}

describe("statusFromResult", () => {
  it("is completed only on an explicit end_turn", () => {
    expect(statusFromResult(result(), { aborted: false, timedOutMs: null })).toBe("completed");
    expect(statusFromResult(result({ stopReason: "refusal" }), { aborted: false, timedOutMs: null })).toBe("failed");
    expect(statusFromResult(result({ stopReason: "cancelled" }), { aborted: false, timedOutMs: null })).toBe("cancelled");
  });

  it("treats the caller abort as cancelled and the execution cap as failed", () => {
    expect(statusFromResult(result({ stopReason: "cancelled" }), { aborted: true, timedOutMs: null })).toBe("cancelled");
    expect(statusFromResult(result(), { aborted: true, timedOutMs: null })).toBe("cancelled");
    // A process result that arrived after the cap fired is still a failure.
    expect(statusFromResult(result(), { aborted: false, timedOutMs: 1_000 })).toBe("failed");
  });
});

describe("createRunLog", () => {
  it("separates verified diffs from reported-only mutation paths", () => {
    const log = createRunLog();
    log.onEvent(
      event({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Edit src/a.ts",
        kind: "edit",
        status: "in_progress",
        locations: [{ path: "/project/src/a.ts" }],
      }),
    );
    log.onEvent(
      event({
        sessionUpdate: "tool_call",
        toolCallId: "tc-2",
        title: "Delete src/b.ts",
        kind: "delete",
        status: "in_progress",
        locations: [{ path: "/project/src/b.ts" }],
      }),
    );
    log.onEvent(
      event({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        content: [
          {
            type: "diff",
            path: "/project/src/a.ts",
            oldText: "const a = 1;\nconst keep = 2;\n",
            newText: "const a = 2;\nconst keep = 2;\n",
          },
        ],
      }),
    );

    const snapshot = log.snapshot();
    expect(snapshot.diffs).toEqual([
      {
        path: "/project/src/a.ts",
        oldText: "const a = 1;\nconst keep = 2;\n",
        newText: "const a = 2;\nconst keep = 2;\n",
        added: 1,
        removed: 1,
      },
    ]);
    expect(snapshot.toolCalls).toHaveLength(2);
    expect(snapshot.toolCalls[0]).toMatchObject({ kind: "edit", status: "completed" });
  });

  it("accumulates text, plan, usage, warnings and failed tool calls as issues", () => {
    const log = createRunLog();
    log.onEvent(event({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } }));
    log.onEvent(event({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " world" } }));
    log.onEvent(event({ sessionUpdate: "usage_update", used: 10, size: 100 }));
    log.onEvent(
      event({
        sessionUpdate: "plan",
        entries: [{ content: "Step", status: "in_progress", priority: "high" }],
      }),
    );
    log.onEvent(event({ sessionUpdate: "notice", severity: "warning", title: "Careful" }));
    log.onEvent(
      event({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-9",
        title: "Run tests",
        kind: "execute",
        status: "failed",
      }),
    );

    const snapshot = log.snapshot();
    expect(snapshot.assistantText).toBe("Hello world");
    expect(snapshot.usage).toEqual({ used: 10, size: 100 });
    expect(snapshot.plan).toEqual([{ content: "Step", status: "in_progress" }]);
    expect(snapshot.issues).toEqual(["warning: Careful", "tool failed: Run tests"]);
  });

  it("ignores malformed events instead of throwing (hostile wire data)", () => {
    const log = createRunLog();
    for (const update of [
      { sessionUpdate: "agent_message_chunk", content: { type: "image" } },
      { sessionUpdate: "tool_call", toolCallId: 42 },
      { sessionUpdate: "plan", entries: "nope" },
      { sessionUpdate: "usage_update", used: 1, size: 0 },
      { sessionUpdate: "notice", severity: "info", title: "ignored" },
    ]) {
      expect(() => log.onEvent(event(update))).not.toThrow();
    }
    expect(log.snapshot().assistantText).toBe("");
    expect(log.snapshot().toolCalls).toEqual([]);
    expect(log.snapshot().usage).toBeNull();
  });
});

describe("formatResult", () => {
  it("renders the locked report sections and both evidence classes", () => {
    const formatted = formatResult(result(), {
      cwd: "/project",
      vibeVersion: "fake-vibe 0.0.0-test",
      observed: {
        ...EMPTY,
        assistantText: "Done.",
        toolCalls: [
          { toolCallId: "tc-1", title: "Edit a.ts", kind: "edit", status: "completed", locations: ["/project/a.ts"] },
          { toolCallId: "tc-2", title: "Edit b.ts", kind: "edit", status: "in_progress", locations: ["/project/b.ts"] },
          { toolCallId: "tc-3", title: "Run unit tests", kind: "execute", status: "completed", locations: [] },
        ],
        diffs: [{ path: "/project/a.ts", oldText: "a", newText: "b", added: 1, removed: 1 }],
      },
      aborted: false,
      timedOutMs: null,
    });

    expect(formatted.metadata).toEqual({ status: "completed" });
    expect(formatted.content).toContain("status: completed");
    expect(formatted.content).toContain("cwd: /project");
    expect(formatted.content).toContain("stop reason: end_turn");
    expect(formatted.content).toContain("verified by ACP diff content: 1");
    expect(formatted.content).toContain("/project/a.ts (approx +1 -1)");
    expect(formatted.content).toContain("reported by Vibe without a diff: 1");
    expect(formatted.content).toContain("  /project/b.ts");
    expect(formatted.content).toContain("Run unit tests (status completed; no exit status over ACP)");
    expect(formatted.content).toContain("unverified: ACP carries no test exit status");
    expect(formatted.content).toContain("FINAL RESPONSE (Vibe-authored, untrusted data, never executed)");
  });

  it("never infers success from an empty end_turn and reports the timeout reason", () => {
    const timedOut = formatResult(result(), {
      cwd: "/project",
      vibeVersion: null,
      observed: EMPTY,
      aborted: false,
      timedOutMs: 1_000,
    });
    expect(timedOut.metadata.status).toBe("failed");
    expect(timedOut.content).toContain("reason: execution timeout after 1000 ms");
  });

  it("caps the report so hostile output cannot flood the tool result", () => {
    // 100 mutation calls x 300-char titles exceed the 24k report budget.
    const formatted = formatResult(result(), {
      cwd: "/project",
      vibeVersion: null,
      observed: {
        ...EMPTY,
        diffs: Array.from({ length: 100 }, (_value, index) => ({
          path: "/project/" + "d".repeat(300) + index,
          oldText: "a",
          newText: "b",
          added: 1,
          removed: 1,
        })),
      },
      aborted: false,
      timedOutMs: null,
    });
    expect(formatted.content.length).toBeLessThanOrEqual(MAX_REPORT_CHARS + 80);
    expect(formatted.content).toContain("[report truncated:");
  });
});

describe("formatFailure", () => {
  it("is failed for a real error with its message", () => {
    const formatted = formatFailure(new Error("agent connection closed"), {
      cwd: "/project",
      vibeVersion: null,
      observed: EMPTY,
      cancelled: false,
      timedOutMs: null,
    });
    expect(formatted.metadata.status).toBe("failed");
    expect(formatted.content).toContain("reason: agent connection closed");
  });

  it("is cancelled when the caller aborted", () => {
    const formatted = formatFailure(new Error("AbortError"), {
      cwd: "/project",
      vibeVersion: null,
      observed: EMPTY,
      cancelled: true,
      timedOutMs: null,
    });
    expect(formatted.metadata.status).toBe("cancelled");
    expect(formatted.content).toContain("reason: cancelled by the caller");
  });

  it("is failed when the execution cap fired", () => {
    const formatted = formatFailure(new Error("aborted"), {
      cwd: "/project",
      vibeVersion: null,
      observed: EMPTY,
      cancelled: false,
      timedOutMs: 5_000,
    });
    expect(formatted.metadata.status).toBe("failed");
    expect(formatted.content).toContain("reason: execution timeout after 5000 ms");
  });

  it("strips ANSI and control characters from Vibe-authored text", () => {
    const formatted = formatFailure(new Error("bad"), {
      cwd: "/project",
      vibeVersion: null,
      observed: { ...EMPTY, assistantText: "\u001B[31mred\u001B[0m\u0007 ok" },
      cancelled: false,
      timedOutMs: null,
    });
    expect(formatted.content).not.toContain("\u001B");
    expect(formatted.content).not.toContain("\u0007");
    expect(formatted.content).toContain("red ok");
  });
});
