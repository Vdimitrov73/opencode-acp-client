import { describe, expect, it } from "vitest";

import { applyEvent, createInvocationModel } from "../../../src/tui/model.js";
import { invocationSummary, wireEvent } from "../../helpers/tui-context.js";
import type { InvocationModel } from "../../../src/tui/model.js";

/**
 * Documented assistant cap (model.ts MAX_ASSISTANT_CHARS). `legacyAssistant` is
 * the pre-chunk-ring accumulation path verbatim, so these tests fail on any
 * change to the observable capped string instead of on the internal buffer
 * layout.
 */
const CAP = 20_000;

function legacyAssistant(deltas: readonly string[]): string {
  let assistant = "";
  for (const delta of deltas) {
    const joined = `${assistant}${delta}`;
    assistant = joined.length <= CAP ? joined : joined.slice(joined.length - CAP);
  }
  return assistant;
}

function newModel(): InvocationModel {
  return createInvocationModel(
    invocationSummary({ invocationId: "inv-1", opencodeSessionID: "ses-1" }),
  );
}

function streamAssistant(deltas: readonly string[]): InvocationModel {
  const model = newModel();
  deltas.forEach((delta, index) => {
    applyEvent(model, wireEvent({ seq: index + 1, type: "assistant_chunk", delta }));
  });
  return model;
}

function chunks(text: string, size: number): string[] {
  const out: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    out.push(text.slice(index, index + size));
  }
  return out;
}

describe("assistant accumulation keeps the pre-chunk-ring capped string", () => {
  it("keeps an empty buffer empty", () => {
    expect(streamAssistant([]).assistant).toBe("");
    expect(streamAssistant([""]).assistant).toBe("");
    expect(streamAssistant(["", "", ""]).assistant).toBe("");
  });

  it("keeps a small stream verbatim, chunked one character at a time", () => {
    const deltas = chunks("hello world\nsecond line", 1);
    expect(streamAssistant(deltas).assistant).toBe(legacyAssistant(deltas));
    expect(streamAssistant(deltas).assistant).toBe("hello world\nsecond line");
  });

  it("keeps a stream that lands exactly on the cap untruncated", () => {
    const text = "abcdefghij".repeat(2_000);
    expect(text).toHaveLength(CAP);
    const deltas = chunks(text, 512);
    const assistant = streamAssistant(deltas).assistant;
    expect(assistant).toHaveLength(CAP);
    expect(assistant).toBe(text);
    expect(assistant).toBe(legacyAssistant(deltas));
  });

  it("keeps only the last cap characters once the stream overflows", () => {
    const text = "0123456789".repeat(3_000);
    const deltas = chunks(text, 700);
    const assistant = streamAssistant(deltas).assistant;
    expect(assistant).toHaveLength(CAP);
    expect(assistant).toBe(text.slice(text.length - CAP));
    expect(assistant).toBe(legacyAssistant(deltas));
  });

  it("drops and compacts head chunks on long streams", () => {
    // 200 chunks: more than the ring's compaction threshold, so the head index
    // and the array compaction are both exercised.
    const deltas = Array.from({ length: 200 }, (_, index) => `chunk-${index}-`.padEnd(250, "x"));
    const assistant = streamAssistant(deltas).assistant;
    expect(assistant).toBe(legacyAssistant(deltas));
    expect(assistant).toHaveLength(CAP);
    expect(assistant).not.toContain("chunk-0-");
    expect(assistant.endsWith("chunk-199-".padEnd(250, "x"))).toBe(true);
  });

  it("preserves a surrogate pair split at the cap boundary", () => {
    const text = `${"x".repeat(20)}\uD83D\uDE00${"y".repeat(19_999)}`;
    const deltas = chunks(text, 7);
    const assistant = streamAssistant(deltas).assistant;
    expect(assistant).toBe(legacyAssistant(deltas));
    expect(assistant).toBe(text.slice(text.length - CAP));
    // The cap is a code-unit slice (pre-existing behavior): it may start on a
    // lone low surrogate instead of a whole code point.
    expect(assistant.charCodeAt(0)).toBe(0xde00);
  });

  it("keeps trailing spaces and interior whitespace intact", () => {    const text = `${" ".repeat(300)}tail   \n\n${"z".repeat(100)}  `;
    const deltas = chunks(text, 3);
    expect(streamAssistant(deltas).assistant).toBe(legacyAssistant(deltas));
    expect(streamAssistant(deltas).assistant).toBe(text);
  });

  it("keeps the capped string for 25k one-character deltas", () => {
    // Exercises the small-delta merge and the ring trimming on every append.
    const text = "abcdefghij".repeat(2_500);
    const deltas = chunks(text, 1);
    const assistant = streamAssistant(deltas).assistant;
    expect(assistant).toHaveLength(CAP);
    expect(assistant).toBe(text.slice(text.length - CAP));
    expect(assistant).toBe(legacyAssistant(deltas));
  });

  it("replaces the buffer from assistant_completed and keeps appending after it", () => {
    const completed = "w".repeat(CAP + 25);
    const model = newModel();
    applyEvent(model, wireEvent({ seq: 1, type: "assistant_completed", text: completed }));
    expect(model.assistant).toBe(completed.slice(completed.length - CAP));
    expect(model.finalText).toBe(completed.slice(completed.length - CAP));

    applyEvent(model, wireEvent({ seq: 2, type: "assistant_chunk", delta: "-tail" }));
    expect(model.assistant).toBe(legacyAssistant([completed, "-tail"]));
    expect(model.assistant.endsWith("-tail")).toBe(true);
  });

  it("still exposes assistant as an enumerable plain string for copies", () => {
    const model = streamAssistant(chunks("copy me", 2));
    const copy = { ...model };
    expect(copy.assistant).toBe("copy me");
    expect(Object.keys(model)).toContain("assistant");
    expect(JSON.parse(JSON.stringify(model)).assistant).toBe("copy me");
  });
});
