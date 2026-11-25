import { describe, expect, it } from "vitest";
import {
  ActivityPublisher,
  DEFAULT_COALESCE_MS,
} from "../../src/activity/publisher.js";
import type { WireActivityEvent } from "../../src/activity/store.js";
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
