/**
 * Per-invocation activity wiring (plan 20261125-vibe-live-activity, w5).
 *
 * Failure modes covered: a record begun twice for one invocation; events
 * published before their seq tag exists; thought/secret text surviving into the
 * wire payload; `cancelling` not being visible before the terminal event; a
 * synthesized terminal reopening a closed record; a record left permanently
 * `running` when an unexpected throw skips the outcome; a late append after the
 * terminal reaching the publisher.
 */

import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "opencode-acp-client/vibe";
import { createInvocationActivity, type ActivityPublisherSink } from "../../src/activity/session.js";
import { isLayer1Sanitized } from "../../src/activity/sanitize.js";
import { ActivityStore, type WireActivityEvent } from "../../src/activity/store.js";
import { createManualTimers } from "../helpers/manual-timers.js";

const HOST_SESSION = "ses_host_1";
const INVOCATION = "inv-1";

interface Recorder extends ActivityPublisherSink {
  readonly published: WireActivityEvent[];
  flushCount(): number;
}

function recorder(): Recorder {
  const published: WireActivityEvent[] = [];
  let flushes = 0;
  return {
    published,
    publish(event: WireActivityEvent): void {
      published.push(event);
    },
    flush(): void {
      flushes += 1;
    },
    flushCount: () => flushes,
  };
}

function harness(options: { hostSession?: string } = {}) {
  const manual = createManualTimers();
  const store = new ActivityStore({ timers: manual.timers, now: manual.now });
  const sink = recorder();
  const activity = createInvocationActivity({
    store,
    publisher: sink,
    opencodeSessionID: options.hostSession ?? HOST_SESSION,
    now: () => 1_700_000_000_000,
  });
  return { manual, store, sink, activity };
}

function started(): ActivityEvent {
  return { invocationId: INVOCATION, at: 1, type: "invocation_started" };
}

function chunk(delta: string): ActivityEvent {
  return { invocationId: INVOCATION, at: 2, type: "assistant_chunk", delta };
}

describe("createInvocationActivity", () => {
  it("begins one record from the first event and tags the host session", () => {
    const { store, activity } = harness();

    activity.onActivity(started());
    activity.onActivity(chunk("hello"));

    expect(activity.invocationId).toBe(INVOCATION);
    expect(store.size).toBe(1);
    expect(store.snapshot(INVOCATION)?.invocation).toMatchObject({
      invocationId: INVOCATION,
      opencodeSessionID: HOST_SESSION,
      status: "running",
      closed: false,
    });
  });

  it("publishes seq-tagged, layer-2 sanitized wire events in order", () => {
    const { sink, activity } = harness();

    activity.onActivity(started());
    activity.onActivity(chunk("safe\u001b[31m \u001b[0mtext"));

    expect(sink.published.map((event) => event.type)).toEqual([
      "invocation_started",
      "assistant_chunk",
    ]);
    expect(sink.published.map((event) => event.seq)).toEqual([1, 2]);
    for (const event of sink.published) {
      expect(event.invocationId).toBe(INVOCATION);
      expect(event.opencodeSessionID).toBe(HOST_SESSION);
    }
    const text = sink.published[1] as { delta?: string };
    expect(text.delta).toBe("safe text");
  });

  it("marks the live status cancelling before the terminal event closes it", () => {
    const { store, sink, activity } = harness();

    activity.onActivity(started());
    activity.cancelling();
    expect(store.snapshot(INVOCATION)?.invocation).toMatchObject({
      status: "cancelling",
      closed: false,
    });
    expect(sink.published.map((event) => event.type)).toEqual(["invocation_started"]);

    activity.onActivity({ invocationId: INVOCATION, at: 3, type: "cancelled" });
    expect(store.snapshot(INVOCATION)?.invocation).toMatchObject({
      status: "cancelled",
      closed: true,
    });
    expect(sink.published.at(-1)?.type).toBe("cancelled");
  });

  it("does not reopen a record the facade already closed with its own terminal", () => {
    const { store, sink, activity } = harness();

    activity.onActivity(started());
    activity.onActivity({ invocationId: INVOCATION, at: 3, type: "completed", stopReason: "end_turn" });
    const before = sink.published.length;

    activity.finish({ status: "failed", message: "late failure" });

    expect(sink.published).toHaveLength(before);
    expect(store.snapshot(INVOCATION)?.invocation).toMatchObject({
      status: "completed",
      closed: true,
      lastSeq: 2,
    });
  });

  it("synthesizes the terminal event when the facade never emitted one", () => {
    const { store, sink, activity } = harness();

    activity.onActivity(started());
    activity.finish({ status: "failed", message: "vibe-acp not found" });

    const terminal = sink.published.at(-1);
    expect(terminal).toMatchObject({
      type: "failed",
      message: "vibe-acp not found",
      invocationId: INVOCATION,
      seq: 2,
    });
    expect(store.snapshot(INVOCATION)?.invocation).toMatchObject({
      status: "failed",
      closed: true,
    });
  });

  it("drops late appends after the terminal event (store closed flag)", () => {
    const { store, sink, activity } = harness();

    activity.onActivity(started());
    activity.onActivity({ invocationId: INVOCATION, at: 3, type: "cancelled" });
    const before = sink.published.length;

    activity.onActivity(chunk("late 1"));
    activity.onActivity({ invocationId: INVOCATION, at: 4, type: "process_exited", code: 0, signal: null, intentional: true });

    expect(sink.published).toHaveLength(before);
    expect(store.snapshot(INVOCATION)?.invocation.lastSeq).toBe(2);
  });

  it("closes an open record as failed on dispose and flushes the publisher", () => {
    const { store, sink, activity } = harness();
    activity.onActivity(started());

    activity.dispose();
    activity.dispose();

    expect(sink.flushCount()).toBe(1);
    expect(store.snapshot(INVOCATION)?.invocation).toMatchObject({
      status: "failed",
      closed: true,
    });
    // Nothing may be published after teardown.
    const before = sink.published.length;
    activity.onActivity(chunk("after dispose"));
    expect(sink.published).toHaveLength(before);
  });

  it("publishes nothing when the facade never emitted an event", () => {
    const { store, sink, activity } = harness();

    activity.cancelling();
    activity.finish({ status: "completed", stopReason: "end_turn" });
    activity.dispose();

    expect(activity.invocationId).toBeNull();
    expect(store.size).toBe(0);
    expect(sink.published).toHaveLength(0);
  });

  it("falls back to a non-empty host session id (summary schema minLength)", () => {
    const { store, activity } = harness({ hostSession: "" });

    activity.onActivity(started());

    expect(store.snapshot(INVOCATION)?.invocation.opencodeSessionID).toBe("unknown");
  });
});

/**
 * S1 (plan 20261206-plugin-perf-fixes): `terminalEvent` synthesizes an event
 * inside the plugin, so it never passes layer 1 and never carries the layer-1
 * trust marker. It must therefore always take the full layer-2 path.
 *
 * Failure mode covered: a secret-shaped failure message reaching the broadcast
 * because the fast path trusted a plugin-synthesized event.
 */
describe("createInvocationActivity: synthesized terminal sanitization", () => {
  const SECRET = "sk-testcanary1234567890abcdef";
  const ENV_SECRET = "supersecretvalue";

  it("redacts and strips a synthesized terminal failure message", () => {
    const { sink, activity } = harness();

    activity.onActivity(started());
    activity.finish({
      status: "failed",
      message: `\u001b[31mboom ${SECRET} token=${ENV_SECRET}\u001b[0m`,
    });

    const wire = sink.published.at(-1);
    if (wire === undefined) throw new Error("expected a terminal event");
    expect(wire.type).toBe("failed");
    const message = (wire as { message?: string }).message ?? "";
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(ENV_SECRET);
    expect(message).not.toContain("\u001b");
    expect(message).toContain("[redacted]");
    expect(message).toContain("boom");
  });

  it("never marks a synthesized terminal event as layer-1 sanitized", () => {
    const { store, sink, activity } = harness();

    activity.onActivity(started());
    activity.finish({ status: "failed", message: "plain failure" });

    const wire = sink.published.at(-1);
    if (wire === undefined) throw new Error("expected a terminal event");
    expect(isLayer1Sanitized(wire)).toBe(false);
    expect(Object.getOwnPropertySymbols(wire)).toEqual([]);
    expect(store.snapshot(INVOCATION)?.invocation.status).toBe("failed");
  });
});
