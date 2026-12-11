import { describe, expect, it } from "vitest";
import { promptToTask, thinkingOf } from "../../src/prompt.js";

describe("promptToTask", () => {
  it("renders system, user, assistant and tool parts as a transcript", () => {
    const task = promptToTask([
      { role: "system", content: "Be terse." },
      { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me look." },
          {
            type: "tool-call",
            toolCallId: "tc1",
            toolName: "read_file",
            input: { path: "a.txt" },
          },
          { type: "reasoning", text: "secret chain of thought" },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc1",
            toolName: "read_file",
            output: { type: "text", value: "file contents" },
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Now summarize it." }] },
    ]);

    expect(task).toContain("System instructions:\nBe terse.");
    expect(task).toContain("User: Read a.txt");
    expect(task).toContain("Assistant: Let me look.");
    expect(task).toContain('[tool call read_file: {"path":"a.txt"}]');
    expect(task).toContain('[tool result read_file: {"type":"text","value":"file contents"}]');
    expect(task).toContain("User: Now summarize it.");
    expect(task).not.toContain("secret chain of thought");
  });

  it("degrades file parts to attachment labels", () => {
    const task = promptToTask([
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "file", data: "aGVsbG8=", mediaType: "image/png" },
        ],
      },
    ]);
    expect(task).toContain("[attachment: image/png]");
    expect(task).not.toContain("aGVsbG8=");
  });

  it("bounds oversized parts and the whole task", () => {
    const huge = "x".repeat(50_000);
    const task = promptToTask([
      { role: "user", content: [{ type: "text", text: huge }] },
    ]);
    expect(task.length).toBeLessThan(20_000);
    expect(task).toContain("[...truncated...]");
  });
});

describe("thinkingOf", () => {
  it("reads the vibe-agent thinking variant and ignores everything else", () => {
    expect(thinkingOf({ "vibe-agent": { thinking: "high" } })).toBe("high");
    expect(thinkingOf({ "vibe-agent": { thinking: 3 } })).toBeNull();
    expect(thinkingOf({ other: { thinking: "high" } })).toBeNull();
    expect(thinkingOf(undefined)).toBeNull();
  });
});
