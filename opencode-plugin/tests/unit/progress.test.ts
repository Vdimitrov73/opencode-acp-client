import { describe, expect, it, vi } from "vitest";
import type { SessionUpdateEvent } from "opencode-acp-client/vibe";
import {
  createProgressReporter,
  DEFAULT_PROGRESS_INTERVAL_MS,
  MAX_STATUS_CHARS,
} from "../../src/progress.js";
import type { DelegateStatus } from "../../src/result.js";
import { createManualTimers, type ManualTimers } from "../helpers/manual-timers.js";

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

/**
 * Frozen copy of the pre-F6 scheduler: every offered chunk was normalised
 * (`oneLine`) before the cheap drop checks. The differential tests below assert
 * that the reordered reporter produces the same `progress` sequence and the
 * same timer schedule for every scripted input.
 */
function legacyOneLine(text: string, maxChars: number): string {
  const collapsed = text
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= maxChars) return collapsed;
  let end = maxChars - 3;
  const code = collapsed.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${collapsed.slice(0, end)}...`;
}

interface Tuning {
  readonly maxStatusChars?: number;
  readonly minIntervalMs?: number;
}

interface LegacyCourier {
  offer(phase: string, text: string): void;
  finish(status: string): void;
}

function createLegacyCourier(
  sinkTarget: { progress(update: { status: string }): void },
  manual: ManualTimers,
  tuning: Tuning = {},
): LegacyCourier {
  const maxChars = tuning.maxStatusChars ?? MAX_STATUS_CHARS;
  const minIntervalMs = tuning.minIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  let lastPhase: string | null = null;
  let lastStatus: string | null = null;
  let lastSentAt: number | null = null;
  let pending: { phase: string; status: string } | null = null;
  let timer: unknown = null;

  const send = (candidate: { phase: string; status: string }, force = false): void => {
    if (!force && candidate.status === lastStatus) return;
    if (timer !== null) {
      manual.timers.clear(timer);
      timer = null;
    }
    pending = null;
    lastPhase = candidate.phase;
    lastStatus = candidate.status;
    lastSentAt = manual.now();
    sinkTarget.progress({ status: candidate.status });
  };

  return {
    offer(phase: string, text: string): void {
      const status = legacyOneLine(text, maxChars);
      if (status.length === 0 || status === lastStatus) return;
      const candidate = { phase, status };
      const elapsed = lastSentAt === null ? Infinity : manual.now() - lastSentAt;
      if (lastPhase !== phase || elapsed >= minIntervalMs) {
        send(candidate);
        return;
      }
      pending = candidate;
      if (timer !== null) return;
      timer = manual.timers.set(() => {
        timer = null;
        const queued = pending;
        pending = null;
        if (queued !== null) send(queued);
      }, minIntervalMs - elapsed);
    },
    finish(status: string): void {
      send({ phase: "final", status: legacyOneLine(`Vibe ${status}`, maxChars) }, true);
    },
  };
}

type Step =
  | { readonly kind: "offer"; readonly phase: string; readonly text: string }
  | { readonly kind: "finish"; readonly status: DelegateStatus }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "fire" };

interface Trace {
  readonly calls: string[];
  readonly timers: string[];
}

function offer(phase: string, text: string): Step {
  return { kind: "offer", phase, text };
}

function advance(ms: number): Step {
  return { kind: "advance", ms };
}

const FIRE: Step = { kind: "fire" };

/** Runs the script against the optimised reporter and records its trace. */
function runNew(steps: readonly Step[], tuning: Tuning = {}): Trace {
  const manual = createManualTimers();
  const calls: string[] = [];
  const timers: string[] = [];
  const reporter = createProgressReporter(
    {
      progress: (update) => {
        calls.push(update.status);
      },
    },
    {
      timers: manual.timers,
      now: manual.now,
      maxStatusChars: tuning.maxStatusChars,
      minIntervalMs: tuning.minIntervalMs,
    },
  );
  for (const step of steps) {
    switch (step.kind) {
      case "offer":
        reporter.note(step.phase, step.text);
        break;
      case "finish":
        reporter.finish(step.status);
        break;
      case "advance":
        manual.advance(step.ms);
        break;
      case "fire":
        manual.fireAll();
        break;
    }
    timers.push(`${manual.pendingCount()}:${manual.delays().join(",")}`);
  }
  return { calls, timers };
}

/** Runs the same script against the frozen pre-F6 scheduler. */
function runLegacy(steps: readonly Step[], tuning: Tuning = {}): Trace {
  const manual = createManualTimers();
  const calls: string[] = [];
  const timers: string[] = [];
  const courier = createLegacyCourier(
    {
      progress: (update) => {
        calls.push(update.status);
      },
    },
    manual,
    tuning,
  );
  for (const step of steps) {
    switch (step.kind) {
      case "offer":
        courier.offer(step.phase, step.text);
        break;
      case "finish":
        courier.finish(step.status);
        break;
      case "advance":
        manual.advance(step.ms);
        break;
      case "fire":
        manual.fireAll();
        break;
    }
    timers.push(`${manual.pendingCount()}:${manual.delays().join(",")}`);
  }
  return { calls, timers };
}

/** Asserts that the reordered reporter is observationally identical to the old one. */
function expectSameAsLegacy(steps: readonly Step[], tuning: Tuning = {}): Trace {
  const actual = runNew(steps, tuning);
  expect(actual.calls).toEqual(runLegacy(steps, tuning).calls);
  return actual;
}

describe("createProgressReporter behavioural equivalence", () => {
  it("keeps the burst, phase-change and flush sequence of the pre-F6 scheduler", () => {
    const trace = expectSameAsLegacy([
      offer("start", "starting Mistral Vibe"),
      offer("start", "starting Mistral Vibe"),
      advance(10),
      offer("text", "Vibe: hello"),
      offer("text", "Vibe: hello world"),
      offer("text", "Vibe: hello world"),
      advance(DEFAULT_PROGRESS_INTERVAL_MS),
      FIRE,
      // Outside the window the next candidate leaves immediately.
      advance(DEFAULT_PROGRESS_INTERVAL_MS),
      offer("text", "Vibe: second window"),
      // A phase change is immediate even inside the window.
      offer("tool", "edit: a.ts"),
      offer("plan", "plan: 2 entries, 1 done - Step"),
    ]);
    expect(trace.calls).toEqual([
      "starting Mistral Vibe",
      "Vibe: hello",
      "Vibe: hello world",
      "Vibe: second window",
      "edit: a.ts",
      "plan: 2 entries, 1 done - Step",
    ]);
  });

  it("never lets a dropped candidate displace the pending one", () => {
    // Both drop classes (empty status, repeat of the last status) arrive while a
    // different candidate is pending: the pending status must still be flushed.
    const trace = expectSameAsLegacy([
      offer("text", "Vibe: alpha"),
      advance(5),
      offer("text", "Vibe: beta"),
      offer("text", "\u0001\u0002\u0007"),
      offer("text", "   \t \n "),
      offer("text", "Vibe: alpha"),
      advance(DEFAULT_PROGRESS_INTERVAL_MS),
      FIRE,
    ]);
    expect(trace.calls).toEqual(["Vibe: alpha", "Vibe: beta"]);
  });

  it("treats identical raw text under another phase as the old scheduler does", () => {
    // Same raw text, different phase, while a candidate is still pending: the
    // old code decided on the computed status, not on the raw text or its phase.
    const trace = expectSameAsLegacy([
      offer("start", "same text"),
      advance(5),
      offer("start", "pending text"),
      offer("tool", "same text"),
      offer("plan", "same text"),
      advance(5),
      offer("text", "pending text"),
      advance(DEFAULT_PROGRESS_INTERVAL_MS),
      FIRE,
      offer("tool", "pending text"),
    ]);
    // The repeated raw text is dropped by its status, not by its phase.
    expect(trace.calls).toEqual(["same text", "pending text"]);
  });

  it("keeps the cheap repeat check scoped to one unchanged window", () => {
    // The same raw text must still leave after a send, after a finish, and when
    // the clock moved past the window without the trailing timer firing.
    const trace = expectSameAsLegacy([
      offer("start", "same text"),
      advance(10),
      offer("start", "same text"),
      { kind: "finish", status: "completed" },
      offer("start", "same text"),
      advance(10),
      offer("text", "one"),
      advance(10),
      offer("text", "two"),
      advance(300),
      offer("text", "two"),
      advance(300),
      FIRE,
    ]);
    expect(trace.calls).toEqual([
      "same text",
      "Vibe completed",
      "same text",
      "one",
      "two",
    ]);
  });

  it("caps oversized chunks and long statuses exactly as before, surrogate pair included", () => {
    const surrogate = `Vibe: ${"a".repeat(110)}\u{1F600}${"b".repeat(20)}`;
    const trace = expectSameAsLegacy([
      offer("text", surrogate),
      advance(5),
      offer("text", "Vibe: " + "z".repeat(500)),
      advance(5),
      offer("text", "Vibe: \u00a0non\u2000breaking\u3000spaces"),
      advance(DEFAULT_PROGRESS_INTERVAL_MS),
      FIRE,
    ]);
    expect(trace.calls[0]).toBe(`Vibe: ${"a".repeat(110)}...`);
    for (const status of trace.calls) {
      expect(status.length).toBeLessThanOrEqual(MAX_STATUS_CHARS);
      // No lone surrogate may survive the cap.
      for (let index = 0; index < status.length; index += 1) {
        const code = status.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = status.charCodeAt(index + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        }
      }
    }
  });

  it("matches the old scheduler over randomized scripts", () => {
    const fragments = [
      "Vibe: hello",
      "Vibe: hello world",
      "Reasoning",
      "tool edit: a.ts",
      "plan: 3 entries, 1 done",
      "ctx 10/100 (10%)",
      "warning: heads up",
      `Vibe: ${"z".repeat(200)}`,
      `Vibe: ${"y".repeat(MAX_STATUS_CHARS - 3)}`,
      `Vibe: ${"a".repeat(110)}\u{1F600}tail`,
      "\u0001\u0002\u0007",
      "   \t \n ",
      "\u00a0\u3000",
      "Vibe: line\none\t\u0007",
      "Vibe: \u00a0non\u2000breaking",
      "a",
      "ab",
      "abc",
    ];
    const phases = ["start", "text", "reasoning", "tool", "plan", "usage", "notice", "final", ""];
    const statuses: DelegateStatus[] = ["completed", "failed", "canceled", "timeout"];
    // Deterministic LCG: the corpus is reproducible, so a failure is a real one.
    let state = 20261206;
    const next = (limit: number): number => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state % limit;
    };
    for (let script = 0; script < 60; script += 1) {
      const steps: Step[] = [];
      for (let index = 0; index < 25; index += 1) {
        const roll = next(100);
        if (roll < 60) steps.push(offer(phases[next(phases.length)]!, fragments[next(fragments.length)]!));
        else if (roll < 70) steps.push({ kind: "finish", status: statuses[next(statuses.length)]! });
        else if (roll < 90) steps.push(advance(next(250)));
        else steps.push(FIRE);
      }
      const actual = runNew(steps);
      const expected = runLegacy(steps);
      expect(actual.calls, `script ${script}`).toEqual(expected.calls);
      expect(actual.timers, `script ${script}`).toEqual(expected.timers);
    }
  });

  it("matches the old scheduler for custom caps and intervals", () => {
    const script: Step[] = [
      offer("text", "Vibe: alpha beta"),
      advance(5),
      offer("text", "Vibe: alpha beta gamma"),
      offer("text", "Vibe: alpha beta"),
      offer("text", "\u0001\u0002"),
      advance(60),
      FIRE,
      offer("text", "Vibe: delta"),
      advance(300),
      offer("text", "Vibe: delta"),
      advance(5),
      offer("text", `Vibe: ${"w".repeat(80)}`),
      { kind: "finish", status: "failed" },
    ];
    // Caps of three or less make `truncate` slice from the end of the line, so
    // they exercise the exact fallback of the drop pre-check.
    for (const tuning of [
      {},
      { maxStatusChars: 40 },
      { maxStatusChars: 5 },
      { maxStatusChars: 4 },
      { maxStatusChars: 3 },
      { maxStatusChars: 2 },
      { minIntervalMs: 100 },
      { maxStatusChars: 5, minIntervalMs: 100 },
    ] satisfies Tuning[]) {
      expectSameAsLegacy(script, tuning);
    }
  });
});

describe("createProgressReporter hot path", () => {
  /** Counts `oneLine` calls: both of its regex replaces go through `replace`. */
  function countNormalisations(run: () => void): number {
    const spy = vi.spyOn(String.prototype, "replace");
    try {
      run();
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  }

  it("spends no normalisation on a burst of identical raw chunks", () => {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });

    let burst = 0;
    const first = countNormalisations(() => {
      reporter.emitProgress(thoughtUpdate("secret"));
    });
    burst = countNormalisations(() => {
      for (let index = 0; index < 500; index += 1) reporter.emitProgress(thoughtUpdate("secret"));
    });

    // Only the status that was actually sent was normalised (2 regex passes).
    expect(first).toBe(2);
    expect(burst).toBe(0);
    expect(target.calls.map((call) => call["status"])).toEqual(["Reasoning"]);
    expect(manual.pendingCount()).toBe(0);
  });

  it("normalises one candidate per window instead of every deferred chunk", () => {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });

    const replacements = countNormalisations(() => {
      reporter.note("text", "a");
      // Distinct raws of varying length: the cheap checks keep deferring them.
      for (let index = 0; index < 200; index += 1) {
        reporter.note("text", "x".repeat(2 + (index % 3)));
      }
      manual.advance(DEFAULT_PROGRESS_INTERVAL_MS);
      manual.fireAll();
    });

    // The immediate send plus the single trailing flush: 2 normalisations.
    expect(replacements).toBe(4);
    expect(target.calls.map((call) => call["status"])).toEqual(["a", "xxx"]);
  });
});

describe("createProgressReporter update mappings", () => {
  function statusOf(event: SessionUpdateEvent): unknown {
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });
    reporter.emitProgress(event);
    return target.calls[0]?.["status"];
  }

  it("maps tool, plan, usage and notice updates onto their status lines", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ sessionUpdate: "tool_call", title: "Edit a.ts", kind: "edit" }, "edit: Edit a.ts"],
      [{ sessionUpdate: "tool_call", title: "Edit a.ts" }, "tool: Edit a.ts"],
      [
        { sessionUpdate: "tool_call_update", title: "Edit a.ts", kind: "edit", status: "completed" },
        "tool Edit a.ts (edit) completed",
      ],
      [{ sessionUpdate: "tool_call_update", status: "failed" }, "tool failed"],
      [
        {
          sessionUpdate: "plan",
          entries: [
            { content: "First", status: "completed" },
            { content: "Second", status: "in_progress" },
            { content: "Third", status: "pending" },
          ],
        },
        "plan: 3 entries, 1 done - Second",
      ],
      [{ sessionUpdate: "plan" }, "plan updated"],
      [{ sessionUpdate: "usage_update", used: 10, size: 100 }, "ctx 10/100 (10%)"],
      [{ sessionUpdate: "usage_update", used: 10 }, "context update"],
      [{ sessionUpdate: "notice", severity: "warning", title: "heads up" }, "warning: heads up"],
      [{ sessionUpdate: "notice", title: "heads up" }, "info: heads up"],
      [{ sessionUpdate: "unknown_update" }, undefined],
    ];
    for (const [update, expected] of cases) {
      expect(statusOf({ sessionId: "s", update } as unknown as SessionUpdateEvent), String(expected)).toBe(
        expected,
      );
    }
  });

  it("drops whitespace-only chunks and lines that collapse to nothing", () => {
    expect(statusOf(textUpdate("   \t\n"))).toBeUndefined();

    // A status line made only of control characters collapses to nothing.
    const manual = createManualTimers();
    const target = sink();
    const reporter = createProgressReporter(target, { timers: manual.timers, now: manual.now });
    reporter.note("text", "\u0001\u0002\u0007");
    reporter.note("tool", "\u0001\u0002\u0007");
    expect(target.calls).toEqual([]);
    expect(manual.pendingCount()).toBe(0);
  });
});
