import { describe, expect, it } from "vitest";
import { TurnConverter } from "../../src/stream.js";

function ev(update: Record<string, unknown>) {
  return { sessionId: "s", update } as never;
}

function textChunk(text: string) {
  return ev({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

describe("TurnConverter", () => {
  it("opens and closes text and reasoning blocks once each", () => {
    const converter = new TurnConverter();
    const parts = [
      ...converter.handle(textChunk("a")),
      ...converter.handle(textChunk("b")),
      ...converter.handle(ev({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "why" } })),
      ...converter.handle(textChunk("c")),
      ...converter.finishParts(),
    ];
    expect(parts.map((p) => p.type)).toEqual([
      "text-start",
      "text-delta",
      "text-delta",
      "text-end",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-end",
    ]);
    expect(converter.text).toBe("abc");
    expect(converter.content).toMatchObject([
      { type: "text", text: "ab" },
      { type: "reasoning", text: "why" },
      { type: "text", text: "c" },
    ]);
  });

  it("announces a tool call once and settles it once", () => {
    const converter = new TurnConverter();
    const announced = [
      ...converter.handle(ev({
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        status: "in_progress",
        rawInput: { path: "a.txt" },
        _meta: { tool_name: "read_file" },
      })),
      // Duplicate announcement sighting: no second tool-call part.
      ...converter.handle(ev({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "in_progress",
        rawInput: { path: "a.txt" },
        _meta: { tool_name: "read_file" },
      })),
    ];
    expect(announced).toEqual([
      expect.objectContaining({
        type: "tool-call",
        toolCallId: "tc-1",
        toolName: "read_file",
        input: JSON.stringify({ path: "a.txt" }),
        providerExecuted: true,
      }),
    ]);

    const settled = converter.handle(ev({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      content: [{ content: { type: "text", text: "file body" } }],
    }));
    expect(settled).toEqual([
      expect.objectContaining({
        type: "tool-result",
        toolCallId: "tc-1",
        toolName: "read_file",
        result: "file body",
        isError: false,
      }),
    ]);
    // A repeated terminal update settles nothing twice.
    expect(
      converter.handle(ev({
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        status: "completed",
        content: [{ content: { type: "text", text: "again" } }],
      })),
    ).toEqual([]);
  });

  it("waits for a named tool before announcing, and settles failures", () => {
    const converter = new TurnConverter();
    expect(
      converter.handle(ev({
        sessionUpdate: "tool_call",
        toolCallId: "tc-9",
        rawInput: {},
      })),
    ).toEqual([]);
    const announced = converter.handle(ev({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-9",
      status: "failed",
      rawInput: { command: "false" },
      _meta: { tool_name: "bash" },
    }));
    expect(announced.map((p) => p.type)).toEqual(["tool-call", "tool-result"]);
    expect(announced[1]).toMatchObject({ isError: true });
  });

  it("settles unsettled calls as errors at finish", () => {
    const converter = new TurnConverter();
    converter.handle(ev({
      sessionUpdate: "tool_call",
      toolCallId: "tc-2",
      rawInput: {},
      _meta: { tool_name: "grep" },
    }));
    const tail = converter.finishParts();
    expect(tail).toEqual([
      expect.objectContaining({ type: "tool-result", toolCallId: "tc-2", isError: true }),
    ]);
    expect(converter.finishParts()).toEqual([]);
  });

  it("renders a plan as a todowrite pair with only content/status", () => {
    const converter = new TurnConverter();
    const parts = converter.handle(ev({
      sessionUpdate: "plan",
      entries: [
        { content: "step one", status: "in_progress", priority: "high" },
        { content: "step two", status: "pending" },
      ],
    }));
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ type: "tool-call", toolName: "todowrite", providerExecuted: true });
    const input = JSON.parse((parts[0] as { input: string }).input) as {
      todos: Array<Record<string, unknown>>;
    };
    expect(input.todos).toEqual([
      { content: "step one", status: "in_progress" },
      { content: "step two", status: "pending" },
    ]);
    expect(parts[1]).toMatchObject({ type: "tool-result", toolName: "todowrite", result: "", isError: false });
  });
});
