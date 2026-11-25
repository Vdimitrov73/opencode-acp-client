import { describe, expect, it, vi } from "vitest";
import type { SessionUpdateEvent } from "opencode-acp-client/vibe";
import {
  createProgressReporter,
  DEFAULT_PROGRESS_INTERVAL_MS,
  MAX_STATUS_CHARS,
} from "../../src/progress.js";
import { createManualTimers } from "../helpers/manual-timers.js";

function textUpdate(text: string): SessionUpdateEvent {
  return {
    sessionId: "sess-1",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  } as unknown as SessionUpdateEvent;
}

function thoughtUpdate(text: string): SessionUpdateEvent {
  return {
    sessionId: "sess-1",
    update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
  } as unknown as SessionUpdateEvent;
}

function sink() {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    progress: vi.fn(async (update: Record<string, unknown>) => {
      calls.push(update);
    }),
  };
}

describe("createProgressReporter", () => {
  it("throttles a burst to one call per window and only sends the status key", () => {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });

    for (let index = 0; index < 200; index += 1) reporter.emitProgress(textUpdate(`chunk ${index}`));
    // Same phase, no time passed: exactly the first status left.
    expect(target.calls).toHaveLength(1);
    expect(Object.keys(target.calls[0] ?? {})).toEqual(["status"]);

    // The trailing candidate flushes when the window elapses.
    manual.advance(DEFAULT_PROGRESS_INTERVAL_MS);
    manual.fireAll();
    expect(target.calls.length).toBe(2);
    for (const call of target.calls) expect(Object.keys(call)).toEqual(["status"]);
  });

  it("emits immediately on a phase change (start -> tool -> plan) and forces the final status", () => {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });

    reporter.note("start", "starting Mistral Vibe");
    reporter.emitProgress({
      sessionId: "s",
      update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Edit a.ts", kind: "edit", status: "in_progress" },
    } as unknown as SessionUpdateEvent);
    reporter.emitProgress({
      sessionId: "s",
      update: { sessionUpdate: "plan", entries: [{ content: "Step", status: "in_progress" }] },
    } as unknown as SessionUpdateEvent);
    reporter.finish("completed");
    // Repeating the same final status is still emitted on finish.
    reporter.finish("completed");

    expect(target.calls.map((call) => call["status"])).toEqual([
      "starting Mistral Vibe",
      "edit: Edit a.ts",
      "plan: 1 entries, 0 done - Step",
      "Vibe completed",
      "Vibe completed",
    ]);
  });

  it("collapses multi-line statuses to one capped line", () => {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });

    reporter.emitProgress(textUpdate("line one\nline two\u0007\r\n" + "z".repeat(500)));
    const status = String(target.calls[0]?.["status"]);
    expect(status).not.toContain("\n");
    expect(status).not.toContain("\u0007");
    expect(status.length).toBeLessThanOrEqual(MAX_STATUS_CHARS);
  });

  it("sends only the neutral Reasoning status for thoughts and none of their text", () => {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });

    reporter.emitProgress(thoughtUpdate("my secret chain of thought"));
    reporter.emitProgress(thoughtUpdate("another thought"));

    // Neutral indicator only: no chunkText, no `Vibe: ` prefix, no thought text.
    expect(target.calls).toEqual([{ status: "Reasoning" }]);
    expect(JSON.stringify(target.calls)).not.toContain("secret chain of thought");
    expect(JSON.stringify(target.calls)).not.toContain("Vibe: ");
  });

  it("keeps showing message text after a thought (the thought case is isolated)", () => {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });

    reporter.emitProgress(thoughtUpdate("hidden"));
    reporter.emitProgress(textUpdate("visible answer"));

    expect(target.calls.map((call) => call["status"])).toEqual([
      "Reasoning",
      "Vibe: visible answer",
    ]);
    expect(JSON.stringify(target.calls)).not.toContain("hidden");
  });

  it("never lets a throwing or rejecting progress sink abort the delegation", async () => {    const manual = createManualTimers();
    const reporter = createProgressReporter(
      {
        progress: async () => {
          throw new Error("ui gone");
        },
      },
      { timers: manual.timers, now: manual.now },
    );
    expect(() => reporter.emitProgress(textUpdate("hello"))).not.toThrow();

    const syncThrow = createProgressReporter(
      {
        progress: () => {
          throw new Error("sync gone");
        },
      },
      { timers: manual.timers, now: manual.now },
    );
    expect(() => syncThrow.finish("failed")).not.toThrow();
    await Promise.resolve();
  });
});
