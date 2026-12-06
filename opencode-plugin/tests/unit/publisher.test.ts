import { afterAll, describe, expect, it } from "vitest";
import {
  ActivityPublisher,
  DEFAULT_COALESCE_MS,
} from "../../src/activity/publisher.js";
import { REDACTED } from "../../src/activity/sanitize.js";
import type { WireActivityEvent } from "../../src/activity/store.js";
import {
  VIBE_ACTIVITY_EVENT_NAME,
  VIBE_ACTIVITY_EVENT_TYPES,
  VIBE_ACTIVITY_RPC,
} from "../../src/rpc.js";
import { createManualTimers } from "../helpers/manual-timers.js";
import { chunk, wire } from "../helpers/activity-wire.js";

interface Harness {
  readonly publisher: ActivityPublisher;
  readonly manual: ReturnType<typeof createManualTimers>;
  readonly emitted: WireActivityEvent[];
  readonly errors: unknown[];
}

function createPublisher(
  overrides: {
    emit?: (event: WireActivityEvent) => void | Promise<void>;
  } = {},
): Harness {
  const manual = createManualTimers();
  const emitted: WireActivityEvent[] = [];
  const errors: unknown[] = [];
  const publisher = new ActivityPublisher({
    emit:
      overrides.emit ??
      ((event) => {
        emitted.push(event);
      }),
    timers: manual.timers,
    onEmitError: (error) => {
      errors.push(error);
    },
  });
  return { publisher, manual, emitted, errors };
}

function reasoning(active: boolean, seq: number, invocationId = "inv_1"): WireActivityEvent {
  return wire(
    { invocationId, at: 1, type: "reasoning_activity", active },
    seq,
  );
}

function usage(
  contextUsed: number,
  seq: number,
  invocationId = "inv_1",
): WireActivityEvent {
  return wire(
    {
      invocationId,
      at: 1,
      type: "usage_updated",
      contextUsed,
      contextSize: 100,
      cost: null,
    },
    seq,
  );
}

function completed(seq: number, invocationId = "inv_1"): WireActivityEvent {
  return wire(
    { invocationId, at: 1, type: "completed", stopReason: "end_turn" },
    seq,
  );
}

function toolStarted(seq: number, invocationId = "inv_1"): WireActivityEvent {
  return wire(
    {
      invocationId,
      at: 1,
      type: "tool_started",
      toolCallId: `tc_${seq}`,
      title: "Read",
      kind: "read",
      status: "pending",
    },
    seq,
  );
}

describe("ActivityPublisher: coalescing", () => {
  it("uses a 75 ms window inside the locked 50-100 ms range", () => {
    expect(DEFAULT_COALESCE_MS).toBeGreaterThanOrEqual(50);
    expect(DEFAULT_COALESCE_MS).toBeLessThanOrEqual(100);
  });

  it("merges adjacent assistant chunks into one event after the window", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("a", 1));
    publisher.publish(chunk("b", 2));
    publisher.publish(chunk("c", 3));

    expect(emitted).toEqual([]);
    expect(manual.delays()).toEqual([DEFAULT_COALESCE_MS]);
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "assistant_chunk",
      delta: "abc",
      seq: 3,
      invocationId: "inv_1",
    });
    expect(manual.pendingCount()).toBe(0);
  });

  it("keeps a separate group per invocation and never merges across a gap", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("a", 1, "inv_a"));
    publisher.publish(chunk("b", 1, "inv_b"));
    publisher.publish(chunk("c", 2, "inv_a"));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted.map((event) => [event.invocationId, (event as { delta: string }).delta])).toEqual([
      ["inv_a", "ac"],
      ["inv_b", "b"],
    ]);
  });

  it("does not merge text across an intervening immediate event", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("a", 1));
    publisher.publish(reasoning(true, 2));
    publisher.publish(chunk("b", 3));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted.map((event) => event.type)).toEqual([
      "assistant_chunk",
      "reasoning_activity",
      "assistant_chunk",
    ]);
    expect((emitted[0] as { delta: string }).delta).toBe("a");
    expect((emitted[2] as { delta: string }).delta).toBe("b");
  });
});

describe("ActivityPublisher: ordering and immediates", () => {
  it("flushes pending text before an immediate tool event, in FIFO order", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("hello ", 1));
    publisher.publish(toolStarted(2));
    publisher.publish(chunk("world", 3));

    expect(emitted.map((event) => event.type)).toEqual([
      "assistant_chunk",
      "tool_started",
    ]);
    expect((emitted[0] as { delta: string }).delta).toBe("hello ");
    expect(manual.pendingCount()).toBe(1);

    manual.fireDelay(DEFAULT_COALESCE_MS);
    expect(emitted.map((event) => event.type)).toEqual([
      "assistant_chunk",
      "tool_started",
      "assistant_chunk",
    ]);
  });

  it("flushes the final text before a terminal event and clears the timer", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("final", 1));
    publisher.publish(completed(2));

    expect(emitted.map((event) => event.type)).toEqual([
      "assistant_chunk",
      "completed",
    ]);
    expect(manual.pendingCount()).toBe(0);
  });

  it("flushes text before assistant_completed", () => {
    const { publisher, emitted } = createPublisher();
    publisher.publish(chunk("done", 1));
    publisher.publish(
      wire(
        { invocationId: "inv_1", at: 1, type: "assistant_completed", text: "done" },
        2,
      ) as WireActivityEvent,
    );

    expect(emitted.map((event) => event.type)).toEqual([
      "assistant_chunk",
      "assistant_completed",
    ]);
  });

  it("treats permission, warning and error events as immediate", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(
      wire(
        {
          invocationId: "inv_1",
          at: 1,
          type: "permission_requested",
          requestId: "r",
          toolCallId: "tc",
          title: "Run",
          kind: "execute",
        },
        1,
      ) as WireActivityEvent,
    );
    publisher.publish(
      wire({ invocationId: "inv_1", at: 1, type: "warning", message: "w" }, 2) as WireActivityEvent,
    );
    publisher.publish(
      wire({ invocationId: "inv_1", at: 1, type: "error", message: "e" }, 3) as WireActivityEvent,
    );

    expect(emitted.map((event) => event.type)).toEqual([
      "permission_requested",
      "warning",
      "error",
    ]);
    expect(manual.pendingCount()).toBe(0);
  });
});

describe("ActivityPublisher: reasoning collapse", () => {
  it("collapses consecutive identical reasoning markers", () => {
    const { publisher, emitted } = createPublisher();
    publisher.publish(reasoning(true, 1));
    publisher.publish(reasoning(true, 2));

    expect(emitted.map((event) => event.type)).toEqual(["reasoning_activity"]);

    publisher.publish(reasoning(false, 3));
    expect(emitted.map((event) => event.type)).toEqual([
      "reasoning_activity",
      "reasoning_activity",
    ]);
    expect((emitted[1] as { active: boolean }).active).toBe(false);
  });

  it("reopens the marker after a terminal event", () => {
    const { publisher, emitted } = createPublisher();
    publisher.publish(reasoning(true, 1));
    publisher.publish(completed(2));
    publisher.publish(reasoning(true, 3));

    const types = emitted.map((event) => event.type);
    expect(types).toEqual(["reasoning_activity", "completed", "reasoning_activity"]);
  });
});

describe("ActivityPublisher: usage last-wins", () => {
  it("emits only the latest usage update of the window", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(usage(10, 1));
    publisher.publish(usage(20, 2));
    publisher.publish(usage(30, 3));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "usage_updated",
      contextUsed: 30,
      seq: 3,
    });
  });

  it("keeps usage ordered relative to buffered text", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(usage(10, 1));
    publisher.publish(chunk("text", 2));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted.map((event) => event.type)).toEqual([
      "usage_updated",
      "assistant_chunk",
    ]);
  });
});

describe("ActivityPublisher: emit-error tolerance", () => {
  it("absorbs a synchronous emit throw and keeps publishing", () => {
    let calls = 0;
    const { publisher, emitted, errors } = createPublisher({
      emit: (event) => {
        calls += 1;
        if (calls === 1) throw new Error("schema rejected");
        emitted.push(event);
      },
    });

    expect(() => publisher.publish(toolStarted(1))).not.toThrow();
    expect(() => publisher.publish(toolStarted(2))).not.toThrow();
    expect(emitted.map((event) => event.type)).toEqual(["tool_started"]);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("schema rejected");
  });

  it("absorbs a rejected emit promise (never an unhandled rejection)", async () => {
    const { publisher, emitted, errors } = createPublisher({
      emit: async (event) => {
        if (event.type === "warning") throw new Error("host rejected payload");
        emitted.push(event);
      },
    });

    expect(() =>
      publisher.publish(
        wire({ invocationId: "inv_1", at: 1, type: "warning", message: "w" }, 1) as WireActivityEvent,
      ),
    ).not.toThrow();
    publisher.publish(toolStarted(2));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(1);
    expect(emitted.map((event) => event.type)).toEqual(["tool_started"]);
  });
});

describe("ActivityPublisher: lifecycle", () => {
  it("flush emits buffered events immediately", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("now", 1));
    publisher.flush();

    expect(emitted).toHaveLength(1);
    expect(manual.pendingCount()).toBe(0);
  });

  it("dispose flushes once and ignores later publishes", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("tail", 1));
    publisher.dispose();

    expect(emitted.map((event) => event.type)).toEqual(["assistant_chunk"]);
    expect(manual.pendingCount()).toBe(0);

    publisher.publish(toolStarted(2));
    expect(emitted).toHaveLength(1);
  });
});

/**
 * P07 finding F1 (plan 20261206-plugin-perf-fixes, task P08): a secret split
 * across two coalesced assistant chunks.
 *
 * Failure mode covered: each delta is sanitized on its own at store append, so
 * "sk-" and "abcdefgh12" both pass while their concatenation is a key; without
 * a redaction pass over the merged delta at flush the broadcast carries the
 * reassembled secret. The redaction runs on the full merged text before the
 * MAX_TEXT cap (plan 20261206-plugin-perf-followups, F3); the cap cases live in
 * the "join-at-flush and merged-delta cap" suite below.
 */
describe("ActivityPublisher: cross-chunk reassembly redaction", () => {
  /**
   * The publisher redacts through the process-wide shared redactor, which
   * collects sensitive-looking env values when it is first constructed, so the
   * value has to be in place before the first flush of this file.
   */
  const ENV_KEY = "P08_REASSEMBLY_TOKEN";
  const ENV_SECRET = "envsecretvalue";
  process.env[ENV_KEY] = ENV_SECRET;
  afterAll(() => {
    delete process.env[ENV_KEY];
  });

  interface Split {
    readonly label: string;
    readonly parts: readonly string[];
  }

  /** Each part is benign alone; only the merge is secret-shaped. */
  const SPLITS: readonly Split[] = [
    { label: "sk-key", parts: ["sk-", "abcdefgh12"] },
    { label: "bearer", parts: ["Bearer ", "abc.def.ghi"] },
    { label: "env-secret", parts: ["envsec", "retvalue"] },
    { label: "hex", parts: ["0123456789abcdef", "0123456789abcdef"] },
  ];

  it("re-redacts a secret that only appears when two deltas are merged", () => {
    for (const split of SPLITS) {
      const merged = split.parts.join("");
      const { publisher, manual, emitted } = createPublisher();
      split.parts.forEach((part, index) => publisher.publish(chunk(part, index + 1)));
      manual.fireDelay(DEFAULT_COALESCE_MS);

      expect(emitted, split.label).toHaveLength(1);
      const event = emitted[0] as { readonly type: string; readonly delta: string };
      expect(event.type, split.label).toBe("assistant_chunk");
      expect(event.delta, split.label).not.toContain(merged);
      expect(event.delta, split.label).toContain(REDACTED);
    }
  });

  it("leaves a non-secret merge byte-identical", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("hello ", 1));
    publisher.publish(chunk("wor", 2));
    publisher.publish(chunk("ld", 3));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    expect((emitted[0] as { readonly delta: string }).delta).toBe("hello world");
  });

});

/**
 * F4b (plan 20261206-plugin-perf-followups): consecutive `tool_updated` events
 * of ONE tool call are last-wins inside the coalesce window.
 *
 * Failure modes covered: without the group the host validates and broadcasts
 * every cumulative diff of a long-running call, and a merge keyed on
 * `toolCallId` alone (ignoring adjacency) would swallow or reorder another
 * call's progress.
 */
describe("ActivityPublisher: tool_updated coalescing", () => {
  function toolUpdated(
    seq: number,
    toolCallId: string,
    updates: { readonly status?: string; readonly title?: string } = {},
    invocationId = "inv_1",
  ): WireActivityEvent {
    const event = {
      invocationId,
      at: 1,
      type: "tool_updated" as const,
      toolCallId,
      ...updates,
    };
    return wire(event, seq) as WireActivityEvent;
  }

  it("emits ONE event with the last payload for repeated updates of one call", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(toolUpdated(1, "tc_1", { status: "pending", title: "Read" }));
    publisher.publish(toolUpdated(2, "tc_1", { status: "in_progress" }));
    publisher.publish(toolUpdated(3, "tc_1", { status: "completed" }));

    expect(emitted).toEqual([]);
    expect(manual.delays()).toEqual([DEFAULT_COALESCE_MS]);
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "tool_updated",
      toolCallId: "tc_1",
      status: "completed",
      seq: 3,
    });
  });

  it("keeps interleaved toolCallIds as separate FIFO entries", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(toolUpdated(1, "tc_1", { title: "Read" }));
    publisher.publish(toolUpdated(2, "tc_2", { title: "Edit" }));
    publisher.publish(toolUpdated(3, "tc_1", { status: "completed" }));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted.map((event) => toolCallIdOf(event))).toEqual(["tc_1", "tc_2", "tc_1"]);
    expect(emitted.map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it("keeps buffered text and tool updates in arrival order", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("thinking", 1));
    publisher.publish(toolUpdated(2, "tc_1", { status: "in_progress" }));
    publisher.publish(chunk("more", 3));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted.map((event) => event.type)).toEqual([
      "assistant_chunk",
      "tool_updated",
      "assistant_chunk",
    ]);
    expect(emitted.map((event) => event.seq)).toEqual([1, 2, 3]);
  });

  it("flushes buffered tool updates ahead of a following terminal event", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(toolUpdated(1, "tc_1", { status: "in_progress" }));
    publisher.publish(completed(2));

    expect(emitted.map((event) => event.type)).toEqual(["tool_updated", "completed"]);
    expect(emitted.map((event) => event.seq)).toEqual([1, 2]);
    expect(manual.pendingCount()).toBe(0);
  });
});

function toolCallIdOf(event: WireActivityEvent): string {
  const value = (event as { readonly toolCallId?: unknown }).toolCallId;
  if (typeof value !== "string") throw new Error(`no toolCallId on ${event.type}`);
  return value;
}

/**
 * F5 (join-at-flush) and F3 (merged-delta cap), plan 20261206-plugin-perf-followups.
 *
 * Failure modes covered: the old per-chunk merge (`last.text += delta` plus a
 * rebuilt event) was quadratic in the window size, and the merged delta was
 * never re-capped, so a long window produced a delta above the wire `MAX_TEXT`
 * (4000) that the host rejects and drops. The redaction pass must run on the
 * FULL merged text first: a cap applied before it could cut a secret in half
 * and broadcast the halves.
 */
describe("ActivityPublisher: join-at-flush and merged-delta cap", () => {
  /** Layer-2/wire truncation marker, kept literal so the pin is explicit. */
  const TRUNCATION_MARKER = "\n[truncated]";
  const MAX_TEXT = 4_000;
  const CAPPED_BODY = MAX_TEXT - TRUNCATION_MARKER.length;

  it("emits the exact concatenation of the window once", () => {
    const parts = ["alpha ".repeat(200), "beta ".repeat(200), "gamma"];
    const { publisher, manual, emitted } = createPublisher();
    parts.forEach((part, index) => publisher.publish(chunk(part, index + 1)));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    expect((emitted[0] as { readonly delta: string }).delta).toBe(parts.join(""));
  });

  it("caps a merged delta over 4000 at exactly 4000 with the marker", () => {
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk("x".repeat(3_000), 1));
    publisher.publish(chunk("y".repeat(3_000), 2));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    const delta = (emitted[0] as { readonly delta: string }).delta;
    expect(delta).toHaveLength(MAX_TEXT);
    expect(delta).toBe(
      `${"x".repeat(3_000)}${"y".repeat(CAPPED_BODY - 3_000)}${TRUNCATION_MARKER}`,
    );
  });

  it("never splits a surrogate pair at the cap point", () => {
    // The cap body ends between the two halves of U+1F600 (a 2-unit char).
    // "q" filler: "a" repeats would trip the long-hex rule instead.
    const head = `${"q".repeat(CAPPED_BODY - 1)}\u{1F600}`;
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk(head, 1));
    publisher.publish(chunk("z".repeat(100), 2));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    const delta = (emitted[0] as { readonly delta: string }).delta;
    expect(delta).toBe(`${"q".repeat(CAPPED_BODY - 1)}${TRUNCATION_MARKER}`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(delta)).toBe(false);
  });

  it("redacts the full merged text before capping it", () => {
    // The secret straddles two chunks and sits inside the first 4000 chars, so
    // it reaches the emitted delta; the cap must see the redacted text. The
    // spaces keep the word boundary the "sk-" rule needs and stop the trailing
    // filler from being swallowed by the same token.
    const secret = "sk-abcdefgh12";
    const prefix = `${"q".repeat(1_000)} `;
    const { publisher, manual, emitted } = createPublisher();
    publisher.publish(chunk(`${prefix}${secret.slice(0, 3)}`, 1));
    publisher.publish(chunk(`${secret.slice(3)} ${"z".repeat(5_000)}`, 2));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    const delta = (emitted[0] as { readonly delta: string }).delta;
    const body = `${prefix}${REDACTED} `;
    expect(delta).toHaveLength(MAX_TEXT);
    expect(delta).not.toContain(secret);
    expect(delta).not.toContain(secret.slice(3));
    expect(delta).toBe(
      `${body}${"z".repeat(CAPPED_BODY - body.length)}${TRUNCATION_MARKER}`,
    );
  });

  it("leaks no key fragment when the cap lands inside a split secret", () => {
    // The cap body ends three characters into the token. A cap applied BEFORE
    // redaction would emit a bare "sk-" prefix; redact-then-cap emits only the
    // start of the redaction marker.
    const { publisher, manual, emitted } = createPublisher();
    const prefix = `${"q".repeat(CAPPED_BODY - 4)} `;
    publisher.publish(chunk(`${prefix}sk-`, 1));
    publisher.publish(chunk(`abcdefgh12 ${"z".repeat(500)}`, 2));
    manual.fireDelay(DEFAULT_COALESCE_MS);

    expect(emitted).toHaveLength(1);
    const delta = (emitted[0] as { readonly delta: string }).delta;
    expect(delta).toHaveLength(MAX_TEXT);
    expect(delta).not.toContain("sk-");
    expect(delta).not.toContain("abcdefgh12");
    expect(delta).toBe(`${prefix}${REDACTED.slice(0, 3)}${TRUNCATION_MARKER}`);
  });
});

/**
 * F4a: hottest-first `oneOf` order in the shared RPC schema.
 *
 * Failure mode covered: `EVENT_VARIANTS` is the per-emit `oneOf` the host
 * validates, so a variant matched early costs every emit; `assistant_chunk`,
 * `tool_updated` and `usage_updated` must come first while every other variant
 * keeps its locked relative order.
 *
 * The pin lives here because rpc.test.ts is the UNCHANGED behavioral contract of
 * the wire schema (it compares type sets, so a pure reorder passes it); the
 * "reordering only, byte-identical variant objects" property itself is asserted
 * from the git diff of src/rpc.ts in the task gate.
 */
describe("RPC variant order", () => {
  const HOT: readonly string[] = ["assistant_chunk", "tool_updated", "usage_updated"];
  const hotTypes = new Set<string>(HOT);

  interface OrderedVariant {
    readonly properties?: Readonly<
      Record<string, { readonly enum?: readonly unknown[] }>
    >;
  }

  it("lists the three hottest variants first and the rest in their locked order", () => {
    const definition = VIBE_ACTIVITY_RPC as unknown as {
      readonly events: Readonly<
        Record<string, { readonly schema: { readonly oneOf: readonly OrderedVariant[] } }>
      >;
    };
    const oneOf = definition.events[VIBE_ACTIVITY_EVENT_NAME]?.schema.oneOf ?? [];
    const declared = oneOf.map((variant) => variant.properties?.["type"]?.enum?.[0]);

    expect(oneOf).toHaveLength(VIBE_ACTIVITY_EVENT_TYPES.length);
    expect(declared).toEqual([
      ...HOT,
      ...VIBE_ACTIVITY_EVENT_TYPES.filter((type) => !hotTypes.has(type)),
    ]);
  });
});
