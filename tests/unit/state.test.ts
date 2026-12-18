import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { NoticeSegment, Segment, ViewState } from "../../src/core/index.js";
import { createStateStore, type StateStore } from "../../src/state/index.js";
import { hashText, sameText } from "../../src/state/segments.js";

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
 * Same length, different content, identical 32-bit FNV-1a hash (found by
 * enumerating four-character suffixes below "const value = "). It pins that a
 * hash match alone never skips counting while the exact comparison still runs.
 */
const HASH_COLLISION_OLD = "const value = yA_S";
const HASH_COLLISION_NEW = "const value = Acka";

const PROJECT = "/project";

function freshStore(options: { maxUnknownUpdates?: number } = {}): StateStore {
  let tick = 0;
  return createStateStore({
    projectDir: PROJECT,
    now: () => 1_000 + tick++,
    maxUnknownUpdates: options.maxUnknownUpdates,
  });
}

function textBlock(value: string): { type: "text"; text: string } {
  return { type: "text", text: value };
}

function allSegments(state: ViewState): readonly Segment[] {
  return [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail?.segments ?? []),
  ];
}

function segmentById(state: ViewState, id: string): Segment | undefined {
  return allSegments(state).find((segment) => segment.id === id);
}

const userChunk = (value: string, messageId = "m1"): SessionUpdate => ({
  sessionUpdate: "user_message_chunk",
  content: textBlock(value),
  messageId,
});

const agentChunk = (value: string, messageId = "m1"): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  content: textBlock(value),
  messageId,
});

const thoughtChunk = (value: string, messageId = "m1"): SessionUpdate => ({
  sessionUpdate: "agent_thought_chunk",
  content: textBlock(value),
  messageId,
});

const toolCall = (id: string, title = `Tool ${id}`): SessionUpdate => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  title,
  name: "read_file",
  kind: "read",
  status: "pending",
  locations: [{ path: `${PROJECT}/src/a.ts`, line: 1 }],
  rawInput: { path: `${PROJECT}/src/a.ts` },
});

const toolUpdate = (id: string): SessionUpdate => ({
  sessionUpdate: "tool_call_update",
  toolCallId: id,
  status: "completed",
  title: `Tool ${id} done`,
  locations: [{ path: `${PROJECT}/src/a.ts`, line: 9 }],
  content: [
    { type: "content", content: textBlock("file contents") },
    {
      type: "diff",
      path: `${PROJECT}/src/a.ts`,
      oldText: "one\n",
      newText: "one\ntwo\n",
    },
    { type: "terminal", terminalId: "term-1" },
  ],
  rawOutput: { ok: true },
});

const planUpdate: SessionUpdate = {
  sessionUpdate: "plan",
  entries: [
    { content: "Read the code", status: "completed", priority: "high" },
    { content: "Write the fix", status: "in_progress", priority: "medium" },
  ],
};

const ALL_VARIANTS: ReadonlyArray<{ name: string; update: SessionUpdate }> = [
  { name: "user_message_chunk", update: userChunk("hello") },
  { name: "agent_message_chunk", update: agentChunk("hello") },
  { name: "agent_thought_chunk", update: thoughtChunk("thinking") },
  { name: "tool_call", update: toolCall("t1") },
  { name: "tool_call_update", update: toolUpdate("t1") },
  { name: "plan", update: planUpdate },
  {
    name: "plan_update",
    update: {
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "p1",
        entries: [{ content: "Updated", status: "pending", priority: "low" }],
      },
    },
  },
  { name: "plan_removed", update: { sessionUpdate: "plan_removed", planId: "p1" } },
  {
    name: "available_commands_update",
    update: {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "search", description: "Search the web", input: { hint: "query" } },
      ],
    },
  },
  {
    name: "current_mode_update",
    update: { sessionUpdate: "current_mode_update", currentModeId: "ask" },
  },
  {
    name: "config_option_update",
    update: {
      sessionUpdate: "config_option_update",
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "vibe",
          options: [{ value: "vibe", name: "Vibe" }],
        },
        { id: "strict", name: "Strict", type: "boolean", currentValue: true },
      ],
    },
  },
  {
    name: "session_info_update",
    update: {
      sessionUpdate: "session_info_update",
      title: "Renamed session",
      updatedAt: "2026-11-23T10:00:00Z",
    },
  },
  {
    name: "usage_update",
    update: {
      sessionUpdate: "usage_update",
      used: 1_200,
      size: 8_000,
      cost: { amount: 0.01, currency: "USD" },
    },
  },
  {
    name: "notice",
    update: {
      sessionUpdate: "notice",
      severity: "warning",
      title: "Watch out",
      description: "Detail",
    },
  },
  {
    name: "compaction_update",
    update: {
      sessionUpdate: "compaction_update",
      compactionId: "c1",
      status: "completed",
      error: null,
    },
  },
  {
    name: "compaction_summary_chunk",
    update: {
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c1",
      content: textBlock("summary"),
    },
  },
  {
    name: "subagent_update",
    update: {
      sessionUpdate: "subagent_update",
      sessionId: "child-1",
      title: "Child agent",
      description: "Explores the repo",
    },
  },
  {
    name: "session_message",
    update: {
      sessionUpdate: "session_message",
      messageId: "sm1",
      content: [textBlock("hello from child")],
    },
  },
  {
    name: "session_message_chunk",
    update: {
      sessionUpdate: "session_message_chunk",
      messageId: "sm1",
      content: textBlock("streamed"),
    },
  },
];

describe("state store initial view", () => {
  it("matches the frozen ViewState bootstrap shape", () => {
    const state = freshStore().getState();
    expect(state.connection).toEqual({ status: "idle", detail: null });
    expect(state.projectDir).toBe(PROJECT);
    expect(state.conversation).toEqual({ finalized: [], tail: null });
    expect(state.toolCalls).toEqual({});
    expect(state.plan).toEqual([]);
    expect(state.unknownUpdates).toEqual([]);
    expect(state.errors).toEqual([]);
  });
});

describe("streaming text deltas", () => {
  it("appends agent deltas in arrival order into one stable segment", () => {
    const store = freshStore();
    store.applyUpdate("s1", agentChunk("Hel"));
    store.applyUpdate("s1", agentChunk("lo"));
    store.applyUpdate("s1", agentChunk("!"));

    const tail = store.getState().conversation.tail;
    expect(tail?.role).toBe("agent");
    expect(tail?.segments).toHaveLength(1);
    const segment = tail?.segments[0];
    expect(segment?.kind).toBe("text");
    if (segment?.kind === "text") {
      expect(segment.text).toBe("Hello!");
      expect(segment.finalized).toBe(false);
    }
  });

  it("keeps reasoning and final text as separate ordered segments", () => {
    const store = freshStore();
    store.applyUpdate("s1", thoughtChunk("think"));
    store.applyUpdate("s1", agentChunk("answer"));

    const segments = store.getState().conversation.tail?.segments ?? [];
    expect(segments.map((segment) => segment.kind)).toEqual([
      "reasoning",
      "text",
    ]);
  });

  it("finalizes a user message before the agent reply and keeps order", () => {
    const store = freshStore();
    store.applyUpdate("s1", userChunk("hi"));
    expect(store.getState().conversation.tail?.role).toBe("user");

    store.applyUpdate("s1", agentChunk("hello back"));

    const state = store.getState();
    expect(state.conversation.finalized).toHaveLength(1);
    expect(state.conversation.finalized[0]?.role).toBe("user");
    expect(state.conversation.tail?.role).toBe("agent");
  });

  it("caps text and reports truncation instead of growing without bound", () => {
    const store = createStateStore({ projectDir: PROJECT, maxTextChars: 4 });
    store.applyUpdate("s1", agentChunk("0123456789"));
    const segment = store.getState().conversation.tail?.segments[0];
    expect(segment?.kind).toBe("text");
    if (segment?.kind === "text") {
      expect(segment.truncated).toBe(true);
      expect(segment.text.startsWith("0123")).toBe(true);
    }
  });
});

describe("tool calls and diffs", () => {
  it("creates a tool call keyed by toolCallId with pending status", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));

    const state = store.getState();
    expect(state.toolCalls["t1"]?.status).toBe("pending");
    expect(state.toolCalls["t1"]?.toolKind).toBe("read");
    expect(segmentById(state, "toolcall:t1")?.kind).toBe("toolcall");
  });

  it("patches status, title, locations and content on tool_call_update", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));
    const before = store.getState();
    store.applyUpdate("s1", toolUpdate("t1"));

    const state = store.getState();
    const tool = state.toolCalls["t1"];
    expect(tool?.status).toBe("completed");
    expect(tool?.title).toBe("Tool t1 done");
    expect(tool?.locations[0]?.line).toBe(9);
    expect(tool?.terminalId).toBe("term-1");
    expect(tool?.outputExcerpt).toContain("file contents");
    expect(before.toolCalls["t1"]?.status).toBe("pending");
  });

  it("turns diff content into a DiffSegment with added/removed counts", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));
    store.applyUpdate("s1", toolUpdate("t1"));

    const diff = segmentById(store.getState(), `diff:t1:${PROJECT}/src/a.ts`);
    expect(diff?.kind).toBe("diff");
    if (diff?.kind === "diff") {
      expect(diff.path).toBe(`${PROJECT}/src/a.ts`);
      expect(diff.oldText).toBe("one\n");
      expect(diff.newText).toBe("one\ntwo\n");
      expect(diff.added).toBe(1);
      expect(diff.removed).toBe(0);
    }
  });

  it("supports interleaved tool calls and patches each by id in place", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolCall("a"));
    store.applyUpdate("s1", toolCall("b"));
    store.applyUpdate("s1", toolUpdate("b"));
    store.applyUpdate("s1", toolUpdate("a"));

    const state = store.getState();
    expect(state.toolCalls["a"]?.status).toBe("completed");
    expect(state.toolCalls["b"]?.status).toBe("completed");
    const ids = (state.conversation.tail?.segments ?? [])
      .filter((segment) => segment.kind === "toolcall")
      .map((segment) => (segment.kind === "toolcall" ? segment.toolCallId : ""));
    expect(ids).toEqual(["a", "b"]);
  });

  it("tolerates a tool_call_update for an unknown id without throwing", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolUpdate("late"));
    const state = store.getState();
    expect(state.errors).toEqual([]);
    expect(state.toolCalls["late"]?.status).toBe("completed");
  });
});

describe("unknown and malformed input", () => {
  it("records an unknown update, preserves raw JSON and renders a placeholder", () => {
    const store = freshStore();
    const update = { sessionUpdate: "future_update", payload: { x: 1 } };
    expect(() => store.applyUpdate("s1", update)).not.toThrow();

    const state = store.getState();
    expect(state.unknownUpdates).toHaveLength(1);
    expect(state.unknownUpdates[0]?.tag).toBe("future_update");
    const placeholder = state.conversation.tail?.segments.find(
      (segment) => segment.kind === "unknown",
    );
    expect(placeholder?.kind).toBe("unknown");
    if (placeholder?.kind === "unknown") {
      expect(placeholder.tag).toBe("future_update");
      expect(placeholder.raw).toEqual(update);
    }
    expect(state.errors).toEqual([]);
  });

  it("audits an unknown variant after usage without disturbing the usage status", () => {
    const store = freshStore();
    store.applyUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 9_029,
      size: 940_000,
    });
    store.applyUpdate("s1", { sessionUpdate: "future_variant", payload: 1 });

    const state = store.getState();
    expect(state.errors).toEqual([]);
    expect(state.unknownUpdates.map((record) => record.tag)).toEqual([
      "future_variant",
    ]);
    expect(state.usage).toMatchObject({
      contextUsed: 9_029,
      contextSize: 940_000,
    });
    expect(
      allSegments(state).filter(
        (segment): segment is NoticeSegment =>
          segment.kind === "notice" && segment.title === "Context usage",
      ),
    ).toHaveLength(1);
  });

  it("audits unknown notification methods from the wildcard fallback", () => {
    const store = freshStore();
    expect(() =>
      store.applyNotification("_/acme/ping", { ping: true }),
    ).not.toThrow();

    const state = store.getState();
    expect(state.unknownUpdates[0]?.tag).toBe("_/acme/ping");
    expect(allSegments(state).some((segment) => segment.kind === "unknown")).toBe(
      true,
    );
  });

  it("caps the unknown update audit list", () => {
    const store = freshStore({ maxUnknownUpdates: 2 });
    store.applyUpdate("s1", { sessionUpdate: "future_a" });
    store.applyUpdate("s1", { sessionUpdate: "future_b" });
    store.applyUpdate("s1", { sessionUpdate: "future_c" });

    expect(store.getState().unknownUpdates.map((entry) => entry.tag)).toEqual([
      "future_b",
      "future_c",
    ]);
  });

  it("records malformed updates in state.errors without throwing", () => {
    const store = freshStore();
    expect(() => store.applyUpdate("s1", null)).not.toThrow();
    expect(() => store.applyUpdate("s1", { sessionUpdate: 42 })).not.toThrow();
    expect(() =>
      store.applyUpdate("s1", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: 5 },
      }),
    ).not.toThrow();

    const state = store.getState();
    expect(state.errors).toHaveLength(3);
    expect(state.errors.every((error) => error.fatal === false)).toBe(true);
    expect(state.conversation.tail).toBeNull();
  });

  it("rejects malformed session/update notification params via state.errors", () => {
    const store = freshStore();
    expect(() =>
      store.applyNotification("session/update", { sessionId: "s1" }),
    ).not.toThrow();
    expect(() =>
      store.applyNotification("session/update", { update: agentChunk("x") }),
    ).not.toThrow();

    expect(store.getState().errors).toHaveLength(2);
  });

  it("keeps reducing valid updates after a malformed one (no corruption)", () => {
    const store = freshStore();
    store.applyUpdate("s1", agentChunk("before-"));
    store.applyUpdate("s1", { sessionUpdate: "agent_message_chunk", content: 7 });
    store.applyUpdate("s1", agentChunk("after"));

    const state = store.getState();
    expect(state.errors).toHaveLength(1);
    const segment = state.conversation.tail?.segments[0];
    expect(segment?.kind).toBe("text");
    if (segment?.kind === "text") {
      expect(segment.text).toBe("before-after");
    }
  });

  it("preserves non-text content as an inert unknown placeholder", () => {
    const store = freshStore();
    store.applyUpdate("s1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", data: "AAAA", mimeType: "image/png" },
      messageId: "m1",
    });

    const state = store.getState();
    expect(state.errors).toEqual([]);
    const segment = state.conversation.tail?.segments[0];
    expect(segment?.kind).toBe("unknown");
    if (segment?.kind === "unknown") {
      expect(segment.tag).toBe("content:image");
      expect(segment.raw).toEqual({
        type: "image",
        data: "AAAA",
        mimeType: "image/png",
      });
    }
  });
});

describe("plan, metadata and usage updates", () => {
  it("replaces the plan checklist and its plan segment", () => {
    const store = freshStore();
    store.applyUpdate("s1", planUpdate);
    expect(store.getState().plan.map((entry) => entry.content)).toEqual([
      "Read the code",
      "Write the fix",
    ]);
    expect(
      store.getState().conversation.tail?.segments.some(
        (segment) => segment.kind === "plan",
      ),
    ).toBe(true);

    store.applyUpdate("s1", {
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "p1",
        entries: [{ content: "Only step", status: "pending", priority: "low" }],
      },
    });
    expect(store.getState().plan.map((entry) => entry.content)).toEqual([
      "Only step",
    ]);
  });

  it("clears the plan on plan_removed", () => {
    const store = freshStore();
    store.applyUpdate("s1", planUpdate);
    store.applyUpdate("s1", { sessionUpdate: "plan_removed", planId: "p1" });

    expect(store.getState().plan).toEqual([]);
    expect(
      store.getState().conversation.tail?.segments.some(
        (segment) => segment.kind === "plan",
      ),
    ).toBe(false);
  });

  it("preserves a markdown plan update as a visible unknown placeholder", () => {
    const store = freshStore();
    store.applyUpdate("s1", planUpdate);
    const update = {
      sessionUpdate: "plan_update",
      plan: { type: "markdown", planId: "p2", content: "# Plan" },
    };
    expect(() => store.applyUpdate("s1", update)).not.toThrow();

    const state = store.getState();
    expect(state.unknownUpdates[0]?.tag).toBe("plan_update:markdown");
    expect(state.plan.map((entry) => entry.content)).toEqual([
      "Read the code",
      "Write the fix",
    ]);
  });

  it("patches the session title via session_info_update", () => {
    const store = freshStore();
    store.setSessionInfo("s1", PROJECT, "Initial");
    store.applyUpdate("s1", {
      sessionUpdate: "session_info_update",
      title: "Renamed",
      updatedAt: "2026-11-23T10:00:00Z",
    });

    const state = store.getState();
    expect(state.sessionTitle).toBe("Renamed");
    expect(state.sessions[0]?.title).toBe("Renamed");
    expect(state.activeSessionId).toBe("s1");
  });

  it("maps config options and available commands into core types", () => {
    const store = freshStore();
    const config = ALL_VARIANTS.find(
      (variant) => variant.name === "config_option_update",
    );
    const commands = ALL_VARIANTS.find(
      (variant) => variant.name === "available_commands_update",
    );
    if (config === undefined || commands === undefined) {
      throw new Error("test fixtures missing");
    }
    store.applyUpdate("s1", config.update);
    store.applyUpdate("s1", commands.update);

    const state = store.getState();
    expect(state.configOptions).toEqual([
      { id: "model", name: "Model", type: "select", value: "vibe" },
      { id: "strict", name: "Strict", type: "boolean", value: true },
    ]);
    expect(state.commands).toEqual([
      { name: "search", description: "Search the web", input: "query" },
    ]);
  });

  it("surfaces usage_update as a visible notice segment", () => {
    const store = freshStore();
    store.applyUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 1_200,
      size: 8_000,
      cost: { amount: 0.01, currency: "USD" },
    });

    const notice = store
      .getState()
      .conversation.tail?.segments.find((segment) => segment.kind === "notice");
    expect(notice?.kind).toBe("notice");
    if (notice?.kind === "notice") {
      expect(notice.title).toBe("Context usage");
      expect(notice.description).toContain("1200 of 8000");
      expect(notice.description).toContain("USD");
    }
    expect(store.getState().usage).toMatchObject({
      contextUsed: 1_200,
      contextSize: 8_000,
    });
  });

  it("keeps one replaceable usage notice across duplicate usage_update and notice updates", () => {
    const store = freshStore();
    const usageNotices = (state: ViewState): readonly NoticeSegment[] =>
      allSegments(state).filter(
        (segment): segment is NoticeSegment =>
          segment.kind === "notice" && segment.title === "Context usage",
      );

    store.applyUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 0,
      size: 940_000,
    });
    for (const used of [1_000, 50_000, 120_000, 120_000, 121_000]) {
      store.applyUpdate("s1", { sessionUpdate: "usage_update", used, size: 940_000 });
    }
    store.applyUpdate("s1", {
      sessionUpdate: "notice",
      severity: "info",
      title: "Context usage",
      description: "121000 of 940000 context tokens",
    });
    store.applyUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 9_029,
      size: 940_000,
    });

    const state = store.getState();
    expect(usageNotices(state)).toHaveLength(1);
    expect(usageNotices(state)[0]?.description).toBe("9029 of 940000 context tokens");
    expect(state.usage).toEqual({
      contextUsed: 9_029,
      contextSize: 940_000,
      cost: null,
    });
    expect(state.errors).toEqual([]);
  });

  it("keeps non-usage, stop and cancel notices append-only alongside usage", () => {
    const store = freshStore();
    store.applyUpdate("s1", {
      sessionUpdate: "notice",
      severity: "info",
      title: "Debug notice",
      description: "first",
    });
    store.applyUpdate("s1", {
      sessionUpdate: "notice",
      severity: "info",
      title: "Debug notice",
      description: "second",
    });
    const notices = allSegments(store.getState())
      .filter((segment): segment is NoticeSegment => segment.kind === "notice")
      .map((notice) => notice.description);
    expect(notices).toEqual(["first", "second"]);
    expect(store.getState().usage).toBeNull();

    store.applyUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 9_029,
      size: 940_000,
    });
    store.finishTurn("max_tokens");
    const stopTitles = allSegments(store.getState())
      .filter((segment): segment is NoticeSegment => segment.kind === "notice")
      .map((notice) => notice.title);
    expect(stopTitles).toContain("Stopped: token limit reached");
    expect(
      allSegments(store.getState()).filter(
        (segment) => segment.kind === "notice" && segment.title === "Context usage",
      ),
    ).toHaveLength(1);

    const cancelStore = freshStore();
    cancelStore.applyUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 1_000,
      size: 940_000,
    });
    cancelStore.applyUpdate("s1", {
      sessionUpdate: "agent_message_chunk",
      content: textBlock("partial"),
      messageId: "msg-1",
    });
    cancelStore.cancel();
    const cancelTitles = allSegments(cancelStore.getState())
      .filter((segment): segment is NoticeSegment => segment.kind === "notice")
      .map((notice) => notice.title);
    expect(cancelTitles).toContain("Turn cancelled");
    expect(
      allSegments(cancelStore.getState()).filter(
        (segment) => segment.kind === "notice" && segment.title === "Context usage",
      ),
    ).toHaveLength(1);
  });

  it("surfaces mode, compaction and subagent updates instead of dropping them", () => {
    const cases: ReadonlyArray<{ name: string; title: string }> = [
      { name: "current_mode_update", title: "Mode changed" },
      { name: "compaction_update", title: "Context compaction: completed" },
      { name: "subagent_update", title: "Subagent: Child agent" },
      { name: "session_message", title: "Session message" },
    ];
    for (const testCase of cases) {
      const fixture = ALL_VARIANTS.find(
        (variant) => variant.name === testCase.name,
      );
      if (fixture === undefined) {
        throw new Error(`missing fixture ${testCase.name}`);
      }
      const store = freshStore();
      store.applyUpdate("s1", fixture.update);
      expect(store.getState().errors).toEqual([]);
      const notice = store
        .getState()
        .conversation.tail?.segments.find(
          (segment) => segment.kind === "notice",
        );
      expect(notice?.kind).toBe("notice");
      if (notice?.kind === "notice") {
        expect(notice.title).toBe(testCase.title);
      }
    }
  });

  it("streams compaction summary and session-message chunks as text", () => {
    const store = freshStore();
    store.applyUpdate("s1", {
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c1",
      content: textBlock("summary-"),
    });
    store.applyUpdate("s1", {
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "c1",
      content: textBlock("more"),
    });
    store.applyUpdate("s1", {
      sessionUpdate: "session_message_chunk",
      messageId: "sm1",
      content: textBlock("streamed"),
    });

    const state = store.getState();
    const texts = (state.conversation.tail?.segments ?? [])
      .filter((segment) => segment.kind === "text")
      .map((segment) => (segment.kind === "text" ? segment.text : ""));
    expect(texts).toContain("summary-more");
    expect(texts).toContain("streamed");
  });
});

describe("turn completion and cancellation", () => {
  it("moves the tail into finalized with end_turn and records usage", () => {
    const store = freshStore();
    store.applyUpdate("s1", agentChunk("done"));
    store.finishTurn("end_turn", {
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });

    const state = store.getState();
    expect(state.conversation.tail).toBeNull();
    expect(state.conversation.finalized).toHaveLength(1);
    expect(state.conversation.finalized[0]?.stopReason).toBe("end_turn");
    expect(state.conversation.finalized[0]?.segments[0]?.finalized).toBe(true);
    expect(state.lastStopReason).toBe("end_turn");
    expect(state.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    });
  });

  it("adds a system row for a non-end_turn stop reason", () => {
    const store = freshStore();
    store.applyUpdate("s1", agentChunk("cut"));
    store.finishTurn("max_tokens");

    const state = store.getState();
    expect(state.conversation.finalized).toHaveLength(2);
    expect(state.conversation.finalized[1]?.role).toBe("system");
    const notice = state.conversation.finalized[1]?.segments[0];
    expect(notice?.kind).toBe("notice");
    if (notice?.kind === "notice") {
      expect(notice.title).toBe("Stopped: token limit reached");
    }
  });

  it("cancels mid-stream: marks tools cancelled, finalizes and leaves a marker", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));
    store.applyUpdate("s1", {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "in_progress",
    });
    store.applyUpdate("s1", agentChunk("partial answer"));
    const finalizedBefore = store.getState().conversation.finalized.length;

    store.cancel();

    const state = store.getState();
    expect(state.conversation.tail).toBeNull();
    expect(state.lastStopReason).toBe("cancelled");
    expect(state.toolCalls["t1"]?.status).toBe("cancelled");
    expect(state.toolCalls["t1"]?.finalized).toBe(true);
    // The agent entry and the "Turn cancelled" stop row both land in history.
    expect(state.conversation.finalized).toHaveLength(finalizedBefore + 2);

    const agentEntry = state.conversation.finalized.find(
      (entry) => entry.role === "agent",
    );
    expect(agentEntry?.stopReason).toBe("cancelled");
    const cancelledTool = agentEntry?.segments.find(
      (segment) => segment.kind === "toolcall",
    );
    expect(cancelledTool?.kind).toBe("toolcall");
    if (cancelledTool?.kind === "toolcall") {
      expect(cancelledTool.status).toBe("cancelled");
      expect(cancelledTool.finalized).toBe(true);
    }
    const marker = agentEntry?.segments.find(
      (segment) => segment.kind === "notice" && segment.title === "Turn cancelled",
    );
    expect(marker).toBeDefined();
    expect(marker?.finalized).toBe(true);
    expect(
      state.conversation.finalized.some((entry) => entry.role === "system"),
    ).toBe(true);
  });

  it("does not reopen the streaming tail for updates arriving after cancel", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));
    store.applyUpdate("s1", agentChunk("partial answer"));
    store.cancel();

    const before = store.getState();
    expect(before.conversation.tail).toBeNull();

    // Live defect (archived live phase-3 record step 5): vibe keeps flushing
    // trailing session/update notifications after session/cancel. Each of these
    // used to reopen a tail that nothing ever finalized, so the view model never
    // returned to idle.
    store.applyUpdate("s1", agentChunk("late trailing text", "m2"));
    store.applyUpdate("s1", {
      sessionUpdate: "usage_update",
      used: 1_000,
      size: 940_000,
    });
    store.applyUpdate("s1", toolUpdate("t1"));

    const after = store.getState();
    expect(after.conversation.tail).toBeNull();
    expect(after.conversation.finalized).toHaveLength(
      before.conversation.finalized.length,
    );
    expect(after.lastStopReason).toBe("cancelled");
    expect(after.conversation.finalized.at(-1)?.role).toBe("system");
  });

  it("streams normally once the next turn begins after a cancel", () => {
    const store = freshStore();
    store.applyUpdate("s1", agentChunk("partial"));
    store.cancel();

    store.beginTurn();
    store.applyUpdate("s1", agentChunk("next turn", "m2"));

    const state = store.getState();
    expect(state.conversation.tail?.role).toBe("agent");
    const tailText = (state.conversation.tail?.segments ?? [])
      .filter((segment) => segment.kind === "text")
      .map((segment) => (segment.kind === "text" ? segment.text : ""));
    expect(tailText).toEqual(["next turn"]);
  });
});

describe("connection, session metadata and subscriptions", () => {
  it("stores connection status and session info", () => {
    const store = freshStore();
    store.setConnection("ready", "v1");
    store.setSessionInfo("s1", "/work", "My session");

    const state = store.getState();
    expect(state.connection).toEqual({ status: "ready", detail: "v1" });
    expect(state.projectDir).toBe("/work");
    expect(state.activeSessionId).toBe("s1");
    expect(state.sessionTitle).toBe("My session");
    expect(state.sessions).toHaveLength(1);
  });

  it("notifies subscribers until unsubscribed", () => {
    const store = freshStore();
    const seen: ViewState[] = [];
    const unsubscribe = store.subscribe((state) => seen.push(state));

    store.applyUpdate("s1", agentChunk("a"));
    store.applyUpdate("s1", agentChunk("b"));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(store.getState());

    unsubscribe();
    store.applyUpdate("s1", agentChunk("c"));
    expect(seen).toHaveLength(2);
  });

  it("resets to the initial view while keeping the bootstrap project dir", () => {
    const store = freshStore();
    store.setConnection("ready");
    store.applyUpdate("s1", agentChunk("text"));
    store.finishTurn("end_turn");

    store.reset();

    const state = store.getState();
    expect(state.connection.status).toBe("idle");
    expect(state.conversation).toEqual({ finalized: [], tail: null });
    expect(state.projectDir).toBe(PROJECT);
    expect(state.lastStopReason).toBeNull();
    expect(state.unknownUpdates).toEqual([]);
    expect(state.errors).toEqual([]);
  });
});

describe("SDK v1 SessionUpdate coverage", () => {
  for (const variant of ALL_VARIANTS) {
    it(`accepts the ${variant.name} variant without errors`, () => {
      const store = freshStore();
      expect(() => store.applyUpdate("s1", variant.update)).not.toThrow();

      const state = store.getState();
      expect(state.errors).toEqual([]);
      expect(state.unknownUpdates).toEqual([]);
    });
  }

  it("handles the whole union in sequence with JSON-serializable state", () => {
    const store = freshStore();
    for (const variant of ALL_VARIANTS) {
      store.applyUpdate("s1", variant.update);
    }
    const state = store.getState();
    expect(state.errors).toEqual([]);
    expect(state.unknownUpdates).toEqual([]);
    expect(() => JSON.stringify(state)).not.toThrow();
  });
});

function manyLines(count: number): string {
  const parts: string[] = [];
  for (let index = 0; index < count; index += 1) {
    parts.push(`export const value${index} = ${index};`);
  }
  return `${parts.join("\n")}\n`;
}

function diffUpdate(id: string, oldText: string | null, newText: string): SessionUpdate {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    status: "in_progress",
    content: [{ type: "diff", path: `${PROJECT}/src/b.ts`, oldText, newText }],
  } as unknown as SessionUpdate;
}

function diffCounts(store: StateStore, id: string): { added: number; removed: number } {
  const segment = segmentById(store.getState(), `diff:${id}:${PROJECT}/src/b.ts`);
  if (segment?.kind !== "diff") throw new Error("expected a diff segment");
  return { added: segment.added, removed: segment.removed };
}

describe("diff line counting", () => {
  beforeEach(() => {
    diffLineCalls.count = 0;
  });

  it("skips the Myers diff for an unchanged pair and reports 0/0", () => {
    const text = manyLines(200);
    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));
    store.applyUpdate("s1", diffUpdate("t1", text, text));

    expect(diffCounts(store, "t1")).toEqual({ added: 0, removed: 0 });
    expect(diffLineCalls.count).toBe(0);
  });

  it("counts a same-length changed pair instead of trusting the length", () => {
    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));
    store.applyUpdate(
      "s1",
      diffUpdate("t1", "const a = 1;\nconst keep = 2;\n", "const a = 9;\nconst keep = 2;\n"),
    );

    expect(diffCounts(store, "t1")).toEqual({ added: 1, removed: 1 });
    expect(diffLineCalls.count).toBe(1);
  });

  it("counts a hash-colliding pair exactly instead of skipping on the hash", () => {
    // The fixture is self-verifying: if the hash or its inputs ever change, this
    // test fails loudly instead of silently losing the collision coverage.
    expect(HASH_COLLISION_OLD).not.toBe(HASH_COLLISION_NEW);
    expect(HASH_COLLISION_OLD.length).toBe(HASH_COLLISION_NEW.length);
    expect(hashText(HASH_COLLISION_OLD)).toBe(hashText(HASH_COLLISION_NEW));

    const store = freshStore();
    store.applyUpdate("s1", toolCall("t1"));
    store.applyUpdate(
      "s1",
      diffUpdate("t1", `${HASH_COLLISION_OLD};\n`, `${HASH_COLLISION_NEW};\n`),
    );

    expect(diffCounts(store, "t1")).toEqual({ added: 1, removed: 1 });
    expect(diffLineCalls.count).toBe(1);
  });

  it("treats only exactly equal texts as unchanged", () => {
    expect(sameText("a\nb", "a\nb")).toBe(true);
    expect(sameText("", "")).toBe(true);
    expect(sameText("a\nb", "a\nc")).toBe(false);
    expect(sameText("a\nb", "a\nbc")).toBe(false);
    expect(sameText(HASH_COLLISION_OLD, HASH_COLLISION_NEW)).toBe(false);
  });
});
