/**
 * Conversation renderer tests (T15).
 *
 * Frames are produced with Ink's synchronous `renderToString`, so the tests are
 * deterministic and do not need a TTY. View states are built through the real
 * reducer (`createStateStore.applyUpdate`) except where a segment cannot be
 * produced by a v1 update (an error segment, a malformed snapshot); those are
 * constructed directly to prove the renderer is total over the state types.
 */

import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";

import type {
  ConversationView,
  MessageEntry,
  ViewState,
} from "../../src/core/index.js";
import { createStateStore, type StateStore } from "../../src/state/index.js";
import { Conversation } from "../../src/tui/conversation/Conversation.js";
import {
  renderCode,
  renderDiff,
  renderMarkdown,
} from "../../src/tui/conversation/render.js";
import { sanitizeText, stripAnsi, truncateText } from "../../src/tui/conversation/sanitize.js";

const PROJECT = "/project";
const SESSION = "session-1";

function createStore(): StateStore {
  let tick = 0;
  return createStateStore({
    projectDir: PROJECT,
    now: () => 1_000 + tick++,
  });
}

function apply(store: StateStore, update: unknown): void {
  store.applyUpdate(SESSION, update);
}

function textBlock(value: string): { type: "text"; text: string } {
  return { type: "text", text: value };
}

const userChunk = (value: string, messageId = "u1"): SessionUpdate => ({
  sessionUpdate: "user_message_chunk",
  content: textBlock(value),
  messageId,
});

const agentChunk = (value: string, messageId = "a1"): SessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  content: textBlock(value),
  messageId,
});

const thoughtChunk = (value: string, messageId = "r1"): SessionUpdate => ({
  sessionUpdate: "agent_thought_chunk",
  content: textBlock(value),
  messageId,
});

const toolCall = (
  id = "t1",
  title = "Read the config",
  status: "pending" | "in_progress" = "pending",
): SessionUpdate => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  title,
  name: "read_file",
  kind: "read",
  status,
  locations: [{ path: `${PROJECT}/src/config.ts`, line: 12 }],
  rawInput: { path: `${PROJECT}/src/config.ts` },
});

const toolUpdateWithDiff = (id = "t2"): SessionUpdate => ({
  sessionUpdate: "tool_call_update",
  toolCallId: id,
  status: "completed",
  title: "Patch the config",
  content: [
    {
      type: "diff",
      path: `${PROJECT}/src/config.ts`,
      oldText: "alpha\n",
      newText: "alpha\nbeta\n",
    },
  ],
});

const diffOnlyCall: SessionUpdate = {
  sessionUpdate: "tool_call",
  toolCallId: "t2",
  title: "Patch the config",
  name: "edit_file",
  kind: "edit",
  status: "in_progress",
  locations: [{ path: `${PROJECT}/src/config.ts` }],
  rawInput: { path: `${PROJECT}/src/config.ts` },
};

const failingCall: SessionUpdate = {
  sessionUpdate: "tool_call",
  toolCallId: "t3",
  title: "Run the tests",
  name: "run",
  kind: "execute",
  status: "pending",
  locations: [],
  rawInput: { command: "npm test" },
};

const failingUpdate: SessionUpdate = {
  sessionUpdate: "tool_call_update",
  toolCallId: "t3",
  status: "failed",
  content: [{ type: "content", content: textBlock("1 test failed: expected 2") }],
  rawOutput: { exitCode: 1 },
};

interface FrameOptions {
  readonly expandedToolCalls?: ReadonlySet<string>;
  readonly width?: number;
}

function frame(state: ViewState, options: FrameOptions = {}): string {
  return renderToString(
    <Conversation
      conversation={state.conversation}
      plan={state.plan}
      lastStopReason={state.lastStopReason}
      expandedToolCalls={options.expandedToolCalls}
      width={options.width ?? 100}
    />,
    { columns: 100 },
  );
}

function frameOf(conversation: ConversationView, options: FrameOptions = {}): string {
  return renderToString(
    <Conversation conversation={conversation} width={options.width ?? 100} />,
    { columns: 100 },
  );
}

describe("sanitize", () => {
  it("strips CSI and OSC sequences from agent text", () => {
    const hostile = "\u001B[31mred\u001B[0m\u001B]0;window title\u0007plain\u009B2J";
    expect(stripAnsi(hostile)).toBe("redplain");
    expect(sanitizeText(hostile)).toBe("redplain");
  });

  it("normalizes CRLF and drops other control characters", () => {
    expect(sanitizeText("a\r\nb\rc\u0007d\te")).toBe("a\nb\ncd\te");
  });

  it("degrades non-string input to an empty string", () => {
    expect(sanitizeText(undefined as unknown as string)).toBe("");
    expect(stripAnsi(null as unknown as string)).toBe("");
  });

  it("marks truncated text explicitly", () => {
    expect(truncateText("abcdef", 3)).toBe("abc\n...(truncated)");
    expect(truncateText("abc", 10)).toBe("abc");
  });
});

describe("render helpers", () => {
  it("renders markdown prose without raw markdown markers", () => {
    const rendered = renderMarkdown("# Title\n\nHello **world**");
    expect(rendered).toContain("Title");
    expect(rendered).toContain("Hello world");
    expect(rendered).not.toContain("**world**");
  });

  it("highlights a known code language and falls back for unknown ones", () => {
    const highlighted = renderCode("const answer = 42;", "js");
    expect(highlighted).toContain("const");
    expect(highlighted).toContain("42");
    expect(highlighted).toContain("\u001B[");
    expect(renderCode("plain code", "not-a-language")).toBe("plain code");
  });

  it("renders added and removed diff lines with prefixes", () => {
    const rendered = renderDiff("alpha\n", "alpha\nbeta\n");
    expect(rendered).toContain("  alpha");
    expect(rendered).toContain("+ beta");
    expect(renderDiff("alpha\nbeta\n", "alpha\n")).toContain("- beta");
  });
});

describe("Conversation", () => {
  it("renders user text with a > prefix and agent markdown with a role label", () => {
    const store = createStore();
    apply(store, userChunk("hello there", "u1"));
    apply(store, agentChunk("Hello **world** and `code`", "a1"));
    store.finishTurn("end_turn");

    const output = frame(store.getState());
    expect(output).toContain("> hello there");
    expect(output).toContain("assistant");
    expect(output).toContain("Hello world");
    expect(output).not.toContain("**world**");
  });

  it("renders a fenced code block through emphasize", () => {
    const store = createStore();
    apply(
      store,
      agentChunk("Run this:\n\n```js\nconst answer = 42;\n```\n", "a2"),
    );
    store.finishTurn("end_turn");

    const output = frame(store.getState());
    expect(output).toContain("const");
    expect(output).toContain("42");
    expect(output).toContain("\u001B[");
  });

  it("renders reasoning text in the streaming tail", () => {
    const store = createStore();
    apply(store, thoughtChunk("weighing the options", "r1"));

    const output = frame(store.getState());
    expect(output).toContain("weighing the options");
  });

  it("renders a tool call collapsed by default and expanded on demand", () => {
    const store = createStore();
    apply(store, toolCall("t1", "Read the config"));
    const state = store.getState();

    const collapsed = frame(state);
    expect(collapsed).toContain("[..]");
    expect(collapsed).toContain("read");
    expect(collapsed).toContain("Read the config");
    expect(collapsed).toContain(`${PROJECT}/src/config.ts:12`);
    expect(collapsed).not.toContain("args:");

    const expanded = frame(state, {
      expandedToolCalls: new Set(["t1"]),
    });
    expect(expanded).toContain("args:");
    expect(expanded).toContain(`"${PROJECT}/src/config.ts"`);
  });

  it("always shows the error excerpt of a failed tool call", () => {
    const store = createStore();
    apply(store, failingCall);
    apply(store, failingUpdate);

    const output = frame(store.getState());
    expect(output).toContain("[!!]");
    expect(output).toContain("1 test failed: expected 2");
  });

  it("renders a diff segment with + and - lines", () => {
    const store = createStore();
    apply(store, diffOnlyCall);
    apply(store, toolUpdateWithDiff("t2"));

    const output = frame(store.getState());
    expect(output).toContain("diff ");
    expect(output).toContain("alpha");
    expect(output).toContain("+ beta");
  });

  it("renders plan entries with status markers", () => {
    const store = createStore();
    apply(store, {
      sessionUpdate: "plan",
      entries: [
        { content: "Read the code", status: "completed", priority: "high" },
        { content: "Write the fix", status: "in_progress", priority: "medium" },
        { content: "Run the tests", status: "pending", priority: "low" },
      ],
    });

    const output = frame(store.getState());
    expect(output).toContain("[x] Read the code");
    expect(output).toContain("[>] Write the fix");
    expect(output).toContain("[ ] Run the tests");
  });

  it("surfaces an unknown update as an inert notice instead of dropping it", () => {
    const store = createStore();
    apply(store, { sessionUpdate: "future_update", payload: { nested: true } });

    const output = frame(store.getState());
    expect(output).toContain("unknown update (future_update)");
  });

  it("shows the stop reason of a cancelled turn", () => {
    const store = createStore();
    apply(store, agentChunk("partial answer", "a3"));
    store.finishTurn("cancelled");

    const output = frame(store.getState());
    expect(output).toContain("(turn ended: cancelled)");
    expect(output).toContain("Turn cancelled");
  });

  it("renders error segments and malformed segments without crashing", () => {
    const errorEntry: MessageEntry = {
      id: "local:1:error",
      role: "system",
      createdAt: 1,
      stopReason: null,
      segments: [
        {
          id: "error:1",
          kind: "error",
          finalized: true,
          code: -32603,
          message: "Internal error: boom",
          fatal: false,
        },
      ],
    };
    const malformedEntry = {
      id: "malformed",
      role: "agent",
      createdAt: 2,
      stopReason: null,
      segments: [
        { id: "broken-text", kind: "text", finalized: true },
        { id: "broken-kind", kind: "future_segment" },
        null,
      ],
    } as unknown as MessageEntry;

    const output = frameOf({
      finalized: [errorEntry, malformedEntry],
      tail: null,
    });
    expect(output).toContain("error (-32603): Internal error: boom");
    expect(output).toContain("unrenderable segment (future_segment)");
  });

  it("keeps earlier content when the view grows", () => {
    const store = createStore();
    apply(store, userChunk("first question", "u1"));
    store.finishTurn("end_turn");
    const before = frame(store.getState());
    expect(before).toContain("first question");

    apply(store, agentChunk("second answer", "a2"));
    store.finishTurn("end_turn");
    const after = frame(store.getState());
    expect(after).toContain("first question");
    expect(after).toContain("second answer");
  });

  it("renders a 500-segment stream within the time budget", () => {
    const store = createStore();
    for (let index = 0; index < 500; index += 1) {
      apply(store, agentChunk(`chunk-${index} `, "long"));
    }
    store.finishTurn("end_turn");

    const started = performance.now();
    const output = frame(store.getState());
    const elapsedMs = performance.now() - started;

    expect(output).toContain("chunk-0");
    expect(output).toContain("chunk-499");
    expect(elapsedMs).toBeLessThan(5_000);
  });
});
