import { afterEach, describe, expect, it, vi } from "vitest";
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
  it("adds a model header line only when a model was selected", () => {
    const base = {
      cwd: "/project",
      vibeVersion: "fake-vibe 0.0.0-test",
      observed: EMPTY,
      aborted: false,
      timedOutMs: null,
    };
    const withModel = formatResult(result(), { ...base, model: "fake-model-b" });
    expect(withModel.content).toContain("\nmodel: fake-model-b\n");

    const withoutModel = formatResult(result(), base);
    expect(withoutModel.content).not.toContain("\nmodel:");
  });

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

/**
 * Same length, different content, identical 32-bit FNV-1a hash (the fixture is
 * shared with tests/unit/state.test.ts). `referenceFnv1a` is the algorithm the
 * run log documents, kept here so the fixture proves itself: a hash match must
 * never skip counting while the exact comparison still runs.
 */
const HASH_COLLISION_OLD = "const value = yA_S";
const HASH_COLLISION_NEW = "const value = Acka";

function referenceFnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function manyLines(count: number): string {
  const parts: string[] = [];
  for (let index = 0; index < count; index += 1) {
    parts.push(`export const value${index} = ${index};`);
  }
  return `${parts.join("\n")}\n`;
}

function diffEvent(toolCallId: string, oldText: string | null, newText: string): SessionUpdateEvent {
  return event({
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: "in_progress",
    content: [{ type: "diff", path: "/project/src/a.ts", oldText, newText }],
  });
}

/** `countLineDelta` is module-private; it splits both sides on "\n" to count. */
function newlineSplits(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter((call) => call[0] === "\n").length;
}

describe("createRunLog diff line deltas (S3)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips the line maps for a diff whose text did not change", () => {
    const text = manyLines(50);
    const spy = vi.spyOn(String.prototype, "split");
    const log = createRunLog();
    log.onEvent(diffEvent("tc-1", text, text));
    const splits = newlineSplits(spy);
    spy.mockRestore();

    expect(splits).toBe(0);
    expect(log.snapshot().diffs).toEqual([
      { path: "/project/src/a.ts", oldText: text, newText: text, added: 0, removed: 0 },
    ]);
  });

  it("counts a same-length changed diff instead of trusting the length", () => {
    const spy = vi.spyOn(String.prototype, "split");
    const log = createRunLog();
    log.onEvent(diffEvent("tc-1", "const a = 1;\n", "const a = 2;\n"));
    const splits = newlineSplits(spy);
    spy.mockRestore();

    expect(splits).toBe(2);
    expect(log.snapshot().diffs[0]).toMatchObject({ added: 1, removed: 1 });
  });

  it("counts a hash-colliding diff exactly instead of skipping on the hash", () => {
    expect(HASH_COLLISION_OLD).not.toBe(HASH_COLLISION_NEW);
    expect(HASH_COLLISION_OLD.length).toBe(HASH_COLLISION_NEW.length);
    expect(referenceFnv1a(HASH_COLLISION_OLD)).toBe(referenceFnv1a(HASH_COLLISION_NEW));

    const log = createRunLog();
    log.onEvent(diffEvent("tc-1", `${HASH_COLLISION_OLD};\n`, `${HASH_COLLISION_NEW};\n`));
    expect(log.snapshot().diffs[0]).toMatchObject({ added: 1, removed: 1 });
  });

  it("keeps the 0/0 skip across repeated updates and still counts a later change", () => {
    const log = createRunLog();
    const same = "export const a = 1;\n";
    log.onEvent(diffEvent("tc-1", same, same));
    log.onEvent(diffEvent("tc-1", same, same));
    expect(log.snapshot().diffs[0]).toMatchObject({ added: 0, removed: 0 });

    log.onEvent(diffEvent("tc-1", same, "export const a = 2;\n"));
    expect(log.snapshot().diffs[0]).toMatchObject({ added: 1, removed: 1 });
  });

  it("keeps the empty file case at 0/0 with an absent oldText", () => {
    const log = createRunLog();
    log.onEvent(diffEvent("tc-1", null, ""));
    expect(log.snapshot().diffs[0]).toMatchObject({
      oldText: null,
      newText: "",
      added: 0,
      removed: 0,
    });
  });
});
