import { describe, expect, it } from "vitest";
import { cleanTitle, fallbackTitle, MAX_TITLE_LENGTH } from "../../src/title.js";

describe("cleanTitle", () => {
  it("normalises framing and caps length", () => {
    expect(cleanTitle("  ## Fix   the bug  ")).toBe("Fix the bug");
    expect(cleanTitle("> quoted title")).toBe("quoted title");
    expect(cleanTitle("- list item")).toBe("list item");
    expect(cleanTitle('"quoted"')).toBe("quoted");
    expect(cleanTitle("x".repeat(250))?.length).toBe(MAX_TITLE_LENGTH);
  });

  it("rejects empty, generic and wrapper titles", () => {
    expect(cleanTitle("")).toBeNull();
    expect(cleanTitle("   ")).toBeNull();
    expect(cleanTitle("New Session")).toBeNull();
    expect(cleanTitle("<opencode-transcript>stuff</opencode-transcript>")).toBeNull();
    expect(cleanTitle("<summary>earlier</summary>")).toBeNull();
  });
});

describe("fallbackTitle", () => {
  it("takes the first usable line of the first user message", () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "earlier" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "<message>\nRepair the parser\nsecond line</message>" },
        ],
      },
    ];
    expect(fallbackTitle(messages)).toBe("Repair the parser");
  });

  it("falls back to a generic name without usable user text", () => {
    expect(fallbackTitle(undefined)).toBe("Vibe session");
    expect(fallbackTitle([])).toBe("Vibe session");
    expect(
      fallbackTitle([{ role: "user", content: [{ type: "text", text: "  " }] }]),
    ).toBe("Vibe session");
    expect(fallbackTitle([null, 42, "text"])).toBe("Vibe session");
  });
});
