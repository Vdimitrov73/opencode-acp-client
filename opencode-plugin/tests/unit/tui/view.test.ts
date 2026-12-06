import { describe, expect, it } from "vitest";

import { applyEvent, createInvocationModel } from "../../../src/tui/model.js";
import { buildPanelView, plain, tail } from "../../../src/tui/view.js";
import { invocationSummary, wireEvent } from "../../helpers/tui-context.js";
import type { InvocationModel } from "../../../src/tui/model.js";

/**
 * The pre-optimization implementations, kept verbatim as the reference: every
 * rendering change in view.ts must stay byte-identical to these.
 */
function legacySplitLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

function legacyTail(text: string, count: number): string[] {
  const lines = legacySplitLines(text);
  return lines.slice(Math.max(0, lines.length - count));
}

function legacyPlain(text: string): string {
  const withoutEscapes = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  let out = "";
  for (const char of withoutEscapes) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      out += " ";
      continue;
    }
    if (code >= 0x80 && code <= 0x9f) continue;
    out += char;
  }
  return out.replace(/[ \t]+$/g, "");
}

function legacyTruncate(text: string, width: number): string {
  if (text.length <= width) return text;
  if (width <= 3) return text.slice(0, width);
  return `${text.slice(0, width - 3)}...`;
}

function lines(size: number, label: string): string {
  const out: string[] = [];
  let length = 0;
  let index = 0;
  while (length < size) {
    const line = `${label}-${index}`;
    out.push(line);
    length += line.length + 1;
    index += 1;
  }
  return out;
}

const CORPUS: readonly string[] = [
  "",
  " ",
  "\n",
  "\n\n\n",
  "single line",
  "line one\nfinal line",
  "line one\r\nfinal line\r\n",
  "crlf\r\nonly\r\nseparators\r\n",
  "trailing spaces   ",
  "trailing tab\t",
  "tab\there\u0007",
  "\u001b[31mred\u001b[0m",
  "lone \u001b escape",
  "csi \u001b[1;32mgreen\u001b[0m text",
  "\u007fdel",
  "\u0080\u009fc1 controls",
  "c0 \u0000\u0001\u000b\f",
  "\u00a0\u1680\u2003\u3000\uFEFF",
  "blank\n   \n\t\nlast",
  "  \n  leading and trailing  \n  ",
  "\uD83D\uDE00 emoji \uD83D\uDE00",
  "\uD83D\uDE00\n\uD83D\uDE00\uD83D\uDE00",
  "a\rb",
  "dash - and (parens) [brackets]",
];

describe("plain() stays byte-identical to the per-character implementation", () => {
  it("matches the reference output for every corpus entry", () => {
    for (const text of CORPUS) {
      expect(plain(text)).toBe(legacyPlain(text));
    }
  });

  it("matches the reference output for a clean 20k buffer", () => {
    // Multi-line input: plain() runs per rendered line, but the slow path also
    // maps line breaks to spaces, so equivalence is checked for it here too.
    const text = lines(20_050, "line").join("\n");
    expect(text.length).toBeGreaterThan(20_000);
    expect(plain(text)).toBe(legacyPlain(text));
    const single = "clean text ".repeat(2_000).trimEnd();
    expect(single.length).toBeGreaterThan(20_000);
    expect(plain(single)).toBe(single);
  });

  it("returns the input unchanged when nothing needs stripping", () => {
    // Fast path: the same string value comes back, so <For> rows that did not
    // change keep their identity and skip re-rendering.
    for (const text of ["plain text", "  padded but not trailing", "", "a\u00a0b"]) {
      expect(plain(text)).toBe(text);
    }
  });

  it("still rewrites the first character and trailing whitespace", () => {
    expect(plain("\u0007bell")).toBe(" bell");
    expect(plain("trailing   ")).toBe("trailing");
    expect(plain("mid  dle")).toBe("mid  dle");
  });
});

describe("tail() stays byte-identical to split-then-slice", () => {
  it("matches the reference tail for every corpus entry and count", () => {
    for (const text of CORPUS) {
      for (const count of [-1, 0, 1, 2, 3, 40, 41]) {
        expect(tail(text, count)).toEqual(legacyTail(text, count));
      }
    }
  });

  it("matches the reference for empty, small, 20k and over-cap buffers", () => {
    const small = ["a", "b", "c", "d"].join("\n");
    const capped = lines(20_050, "line").join("\n");
    const overCap = `${lines(20_050, "old")}\n${lines(20_050, "new")}`;
    expect(capped.length).toBeGreaterThan(20_000);
    expect(overCap.length).toBeGreaterThan(40_000);
    for (const text of ["", small, capped, overCap]) {
      for (const count of [1, 3, 40]) {
        expect(tail(text, count)).toEqual(legacyTail(text, count));
      }
    }
  });

  it("matches the reference for a single 20k line and for mixed blanks", () => {
    const single = "x".repeat(20_000);
    const mixed = `${single}\n   \n\t\n\u00a0\nlast line\n\n`;
    for (const text of [single, mixed]) {
      for (const count of [1, 2, 40]) {
        expect(tail(text, count)).toEqual(legacyTail(text, count));
      }
    }
    expect(tail(single, 40)).toEqual([single]);
    expect(tail(mixed, 2)).toEqual([single, "last line"]);
  });
});

function model(): InvocationModel {
  return createInvocationModel(
    invocationSummary({ invocationId: "inv-1", opencodeSessionID: "ses-1" }),
  );
}

function stream(current: InvocationModel, delta: string, seq: number): void {
  applyEvent(current, wireEvent({ seq, type: "assistant_chunk", delta }));
}

function view(current: InvocationModel, width: number): readonly string[] {
  return buildPanelView(current, {
    width,
    now: 13_000,
    invocations: [current],
    historyExpired: false,
    keybindConflict: false,
  }).lines;
}

function assistantSection(rendered: readonly string[]): string[] {
  const start = rendered.indexOf("Assistant:");
  expect(start).toBeGreaterThanOrEqual(0);
  return rendered.slice(start + 1);
}

describe("rendered assistant lines stay byte-identical", () => {
  const width = 120;

  function expectedAssistantLines(assistant: string): string[] {
    return legacyTail(assistant, 40).map((line) =>
      legacyPlain(legacyTruncate(`  ${line}`, width)),
    );
  }

  it("renders the tail of a small stream", () => {
    const current = model();
    const text = "first\nsecond\nthird\n";
    for (let index = 0; index < text.length; index += 1) {
      stream(current, text[index] ?? "", index + 1);
    }
    expect(current.assistant).toBe("first\nsecond\nthird\n");
    expect(assistantSection(view(current, width))).toEqual(expectedAssistantLines(current.assistant));
  });

  it("renders the same lines for a 20k buffer and for an over-cap stream", () => {
    for (const size of [20_000, 45_000]) {
      const current = model();
      const text = lines(size, "row").join("\n");
      let seq = 0;
      for (let index = 0; index < text.length; index += 97) {
        seq += 1;
        stream(current, text.slice(index, index + 97), seq);
      }
      const rendered = assistantSection(view(current, width));
      expect(rendered).toEqual(expectedAssistantLines(current.assistant));
      expect(rendered).toHaveLength(40);
      expect(rendered[rendered.length - 1]).toBe(
        `  row-${lines(size, "row").length - 1}`,
      );
    }
  });

  it("keeps trailing spaces and escapes out of the rendered lines", () => {
    const current = model();
    stream(current, "clean line\n\u001b[31mred\u001b[0m line   \n", 1);
    const rendered = assistantSection(view(current, width));
    expect(rendered).toEqual(["  clean line", "  red line"]);
    expect(rendered).toEqual(expectedAssistantLines(current.assistant));
  });

  it("renders the final response tail from a capped finalText", () => {
    const current = model();
    const text = `${lines(30_000, "final")}\nlast`;
    applyEvent(current, wireEvent({ seq: 1, type: "assistant_completed", text }));
    applyEvent(current, wireEvent({ seq: 2, type: "completed", stopReason: "end_turn" }));
    const rendered = view(current, width);
    const start = rendered.indexOf("  final response:");
    expect(start).toBeGreaterThanOrEqual(0);
    const finalText = current.finalText ?? "";
    const expected = legacyTail(finalText, 3).map((line) =>
      legacyPlain(legacyTruncate(`    ${line}`, width)),
    );
    expect(rendered.slice(start + 1, start + 1 + expected.length)).toEqual(expected);
  });
});
