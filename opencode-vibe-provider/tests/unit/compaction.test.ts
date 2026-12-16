import { describe, expect, it } from "vitest";
import { COMPACTION_FALLBACK, compactSummary, textLines } from "../../src/compaction.js";

function user(text: string) {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("compactSummary", () => {
  it("carries the objective and the latest asks", () => {
    const summary = compactSummary([
      user("Build the thing"),
      { role: "assistant", content: [{ type: "text", text: "working" }] },
      user("actually make it blue"),
      user("and add tests"),
      user("ship it"),
      user("one more thing"),
    ]);

    expect(summary).toContain("Objective:\nBuild the thing");
    expect(summary).toContain("Latest requests:");
    expect(summary).toContain("- and add tests");
    expect(summary).toContain("- ship it");
    expect(summary).toContain("- one more thing");
    // Only the newest three asks are kept (blue falls off).
    expect(summary).not.toContain("actually make it blue");
  });

  it("carries an earlier checkpoint summary forward instead of the objective", () => {
    const summary = compactSummary([
      user("<conversation-checkpoint>\n<summary>Earlier work on X.</summary>\n</conversation-checkpoint>"),
      user("Continue with Y"),
      user("Then Z"),
    ]);

    expect(summary).toContain("Earlier summary:\nEarlier work on X.");
    expect(summary).not.toContain("Objective:");
    expect(summary).toContain("- Continue with Y");
    expect(summary).toContain("- Then Z");
  });

  it("bounds the carried pieces", () => {
    const summary = compactSummary([
      user("o".repeat(2_000)),
      user("r".repeat(1_000)),
    ]);
    expect(summary.length).toBeLessThan(2_500);
    expect(summary).toContain("...");
  });

  it("falls back to the empty marker when there is no user text", () => {
    expect(compactSummary([])).toBe("Earlier conversation, summarized before compaction.");
    expect(compactSummary([{ role: "assistant", content: "hi" }])).toBe(
      "Earlier conversation, summarized before compaction.",
    );
    expect(COMPACTION_FALLBACK).toContain("could not be read");
  });
});

describe("textLines", () => {
  it("extracts text and attachment labels, skipping reasoning", () => {
    expect(
      textLines([
        { type: "text", text: "hello" },
        { type: "reasoning", text: "hidden" },
        { type: "file", mediaType: "image/png" },
      ]),
    ).toEqual(["hello", "[attachment: image/png]"]);
    expect(textLines("plain string")).toEqual(["plain string"]);
    expect(textLines(undefined)).toEqual([]);
  });
});
