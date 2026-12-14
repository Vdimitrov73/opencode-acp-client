import { describe, expect, it } from "vitest";
import {
  carryCounters,
  contextFromUpdate,
  countsFromUpdate,
  lastCallUsage,
  usageOf,
  UsageTracker,
  type Counts,
} from "../../src/usage.js";

function upd(update: Record<string, unknown>) {
  return { sessionId: "s", update } as never;
}

describe("counter readers", () => {
  it("reads cumulative _meta counters and the used measurement", () => {
    const update = {
      _meta: { promptTokens: 120, cachedTokens: 30, completionTokens: 12 },
      used: 80,
    };
    expect(countsFromUpdate(update)).toEqual({ input: 120, cached: 30, output: 12 });
    expect(contextFromUpdate(update)).toBe(80);
    expect(contextFromUpdate({ used: 0 })).toBeUndefined();
    expect(countsFromUpdate({})).toBeUndefined();
  });

  it("carries omitted counters forward instead of resetting them", () => {
    const previous: Counts = { input: 10, cached: 4, output: 3 };
    expect(carryCounters({ output: 9 }, previous)).toEqual({
      input: 10,
      cached: 4,
      output: 9,
    });
    expect(carryCounters(undefined, previous)).toBe(previous);
  });
});

describe("lastCallUsage", () => {
  it("accepts the bracket only when it reproduces used", () => {
    const usage = lastCallUsage(
      { input: 150, cached: 15, output: 30 },
      { input: 100, cached: 10, output: 20 },
      60,
      { input: 100, cached: 10, output: 20 },
    );
    expect(usage?.inputTokens).toMatchObject({ total: 50, noCache: 45, cacheRead: 5 });
    expect(usage?.outputTokens.total).toBe(10);
  });

  it("falls back to a lower bound when the bracket measured something else", () => {
    const usage = lastCallUsage(
      { input: 150, cached: 15, output: 30 },
      { input: 100, cached: 10, output: 20 },
      40,
      { output: 20 },
    );
    // used(40) - turn output(10) = 30 prompt lower bound; bracket cache
    // delta (5) is inside it.
    expect(usage?.inputTokens.total).toBe(30);
    expect(usage?.inputTokens.cacheRead).toBe(5);
    expect(usage?.outputTokens.total).toBe(10);
  });

  it("treats a backwards output counter as a reset, never negative", () => {
    const usage = lastCallUsage(
      { input: 10, output: 4 },
      { input: 0, output: 0 },
      undefined,
      { output: 100 },
    );
    expect(usage?.outputTokens.total).toBe(4);
  });

  it("reports no input when output is unknown (used would overstate)", () => {
    const usage = lastCallUsage({ input: 10 }, undefined, 25, undefined);
    // No bracket, no output to subtract: input stays unknown.
    expect(usage).toBeUndefined();
  });
});

/**
 * N9 investigation pins: Vibe omits the cache-read counter when it is
 * zero, and PVLPM's shipped conversion (the 0.4.2 meter fix this code
 * mirrors) treats that omission as a known zero for the `noCache`
 * computation while leaving `cacheRead` itself undefined. The host
 * meter reads `noCache`, so occupancy is correct either way; emitting
 * `cacheRead: 0` instead would need host-contract evidence we do not
 * have (AI SDK types allow undefined; PVLPM ships undefined too).
 * These pins lock that verified behavior.
 */
describe("usageOf cache-read split (N9)", () => {
  it("absent cached counter: noCache is the whole prompt, cacheRead stays undefined", () => {
    const usage = usageOf({ input: 100, output: 10 });
    expect(usage.inputTokens).toEqual({
      total: 100,
      noCache: 100,
      cacheRead: undefined,
      cacheWrite: undefined,
    });
  });

  it("explicit zero cached counter: noCache is the whole prompt, cacheRead is 0", () => {
    const usage = usageOf({ input: 100, cached: 0 });
    expect(usage.inputTokens.total).toBe(100);
    expect(usage.inputTokens.noCache).toBe(100);
    expect(usage.inputTokens.cacheRead).toBe(0);
  });

  it("positive cached counter: noCache subtracts it", () => {
    const usage = usageOf({ input: 100, cached: 30 });
    expect(usage.inputTokens.noCache).toBe(70);
    expect(usage.inputTokens.cacheRead).toBe(30);
  });

  it("cached above input: split stays unknown, never clamped", () => {
    const usage = usageOf({ input: 100, cached: 150 });
    expect(usage.inputTokens.total).toBe(100);
    expect(usage.inputTokens.noCache).toBeUndefined();
    expect(usage.inputTokens.cacheRead).toBe(150);
  });

  it("unknown input: noCache stays undefined even with a known cache read", () => {
    const usage = usageOf({ cached: 30 });
    expect(usage.inputTokens.total).toBeUndefined();
    expect(usage.inputTokens.noCache).toBeUndefined();
    expect(usage.inputTokens.cacheRead).toBe(30);
  });

  it("bracket with the cached counter absent on both snapshots reports the full prompt as noCache", () => {
    const usage = lastCallUsage(
      { input: 150, output: 30 },
      { input: 100, output: 20 },
      60,
      { input: 100, output: 20 },
    );
    expect(usage?.inputTokens.total).toBe(50);
    expect(usage?.inputTokens.noCache).toBe(50);
    expect(usage?.inputTokens.cacheRead).toBeUndefined();
  });
});

describe("UsageTracker", () => {
  it("brackets a turn, advances the baseline, and never re-charges", () => {
    const tracker = new UsageTracker({ input: 0, cached: 0, output: 0 });
    tracker.beginTurn();
    tracker.observe(upd({ sessionUpdate: "usage_update", used: 10, _meta: { promptTokens: 8, completionTokens: 2 } }));
    // ^ pre-delivery snapshot: baseline only, not this turn's bracket.
    tracker.observe(upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }));
    tracker.observe(upd({ sessionUpdate: "usage_update", used: 50, _meta: { promptTokens: 48, cachedTokens: 0, completionTokens: 12 } }));
    tracker.observe(upd({ sessionUpdate: "usage_update", used: 60, _meta: { promptTokens: 98, cachedTokens: 5, completionTokens: 22 } }));
    const usage = tracker.settle({ inputTokens: 90, outputTokens: 14, totalTokens: 104 } as never);
    // Final bracket: prompt 98-48=50, output 22-8=14 agreement w/ used 60.
    expect(usage.inputTokens.total).toBe(50);
    expect(usage.outputTokens.total).toBe(14);
    expect(tracker.currentBaseline).toMatchObject({ input: 98, output: 22 });
  });

  it("falls back to reply counters when no snapshot arrived", () => {
    const tracker = new UsageTracker({ input: 0, cached: 0, output: 0 });
    tracker.beginTurn();
    const usage = tracker.settle({ inputTokens: 10, outputTokens: 5, totalTokens: 15 } as never);
    expect(usage.inputTokens.total).toBe(10);
    expect(usage.outputTokens.total).toBe(5);
    expect(tracker.currentBaseline?.output).toBe(5);
  });
});
