import { describe, expect, it, vi } from "vitest";

import { createActivityClient, type ActivityClient } from "../../../src/tui/client.js";
import { closePanel, buildPanelView } from "../../../src/tui/view.js";
import {
  createTuiFixture,
  invocationSummary,
  wireEvent,
} from "../../helpers/tui-context.js";
import type { ActivityEvent, InvocationSnapshot } from "../../../src/tui/types.js";

function snapshot(
  invocationId: string,
  lastSeq: number,
  events: readonly ActivityEvent[],
  overrides: { readonly closed?: boolean } = {},
): InvocationSnapshot {
  return {
    invocation: invocationSummary({ invocationId, lastSeq, ...overrides }),
    events,
  };
}

/** Lets the client's coalesced notify microtask run (and any pending timers). */
async function flushNotify(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** Everything the panel renders for the current selection, for equivalence checks. */
function renderedState(client: ActivityClient): unknown {
  const state = client.state();
  const selected = state.selected;
  if (selected === undefined) throw new Error("selection missing");
  return {
    invocations: state.invocations.map((model) => `${model.invocationId}:${model.status}`),
    selected: selected.invocationId,
    assistant: selected.assistant,
    activity: selected.activity,
    lastSeq: selected.lastSeq,
    status: selected.status,
    plan: selected.plan.map((entry) => `${entry.status}:${entry.content}`),
    lines: buildPanelView(selected, {
      width: 100,
      now: 5_000,
      invocations: state.invocations,
      historyExpired: state.historyExpired,
      keybindConflict: state.keybindConflict,
    }).lines,
  };
}

describe("activity client: subscribe-then-replay race safety", () => {
  it("subscribes before any method call and merges racing live events deduped by (invocationId, seq)", async () => {
    const events: ActivityEvent[] = [
      wireEvent({ seq: 1, type: "invocation_started" }),
      wireEvent({ seq: 2, type: "assistant_chunk", delta: "hello" }),
    ];
    const fixture = createTuiFixture({
      route: { type: "session", sessionID: "ses-1" },
      summaries: [invocationSummary({ invocationId: "inv-1", lastSeq: 3 })],
      snapshots: { "inv-1": snapshot("inv-1", 3, events) },
      // Snapshot does not include the event that landed between snapshot and
      // getEventsAfter; the same seq also arrived live.
      eventsAfter: {
        "inv-1": [wireEvent({ seq: 3, type: "assistant_chunk", delta: " world" })],
      },
    });

    const client = createActivityClient(fixture.context);
    // Delivered while the replay is still in flight: must be buffered.
    fixture.emit(wireEvent({ seq: 2, type: "assistant_chunk", delta: "hello" }));
    fixture.emit(wireEvent({ seq: 3, type: "assistant_chunk", delta: " world" }));
    await client.ready;

    const selected = client.state().selected;
    expect(selected?.invocationId).toBe("inv-1");
    expect(selected?.assistant).toBe("hello world");
    expect(fixture.calls[0]).toBe("rpc");
    expect(fixture.calls[1]).toBe("events.on:activity");
    expect(fixture.calls.indexOf("events.on:activity")).toBeLessThan(
      fixture.calls.indexOf("listInvocations"),
    );
    expect(fixture.calls.filter((call) => call.startsWith("getSnapshot:inv-1"))).toHaveLength(1);
  });

  it("replays events emitted before the TUI subscribed", async () => {
    const fixture = createTuiFixture({
      summaries: [invocationSummary({ invocationId: "inv-1", lastSeq: 2 })],
      snapshots: {
        "inv-1": snapshot("inv-1", 2, [
          wireEvent({ seq: 1, type: "invocation_started" }),
          wireEvent({
            seq: 2,
            type: "plan_updated",
            entries: [
              { content: "read file", status: "completed", priority: "medium" },
              { content: "edit file", status: "in_progress", priority: "high" },
            ],
          }),
        ]),
      },
    });

    const client = createActivityClient(fixture.context);
    await client.ready;

    const selected = client.state().selected;
    expect(selected?.plan).toHaveLength(2);
    expect(selected?.plan[1]).toMatchObject({ content: "edit file", status: "in_progress" });
  });

  it("ignores duplicate seq and malformed payloads", async () => {
    const fixture = createTuiFixture({
      summaries: [invocationSummary({ invocationId: "inv-1" })],
      snapshots: {
        "inv-1": snapshot("inv-1", 1, [
          wireEvent({ seq: 1, type: "assistant_chunk", delta: "one" }),
        ]),
      },
    });
    const client = createActivityClient(fixture.context);
    await client.ready;

    fixture.emit(wireEvent({ seq: 1, type: "assistant_chunk", delta: "one" }));
    fixture.emit({ nonsense: true });
    fixture.emit("not an event");

    expect(client.state().selected?.assistant).toBe("one");
  });
});

describe("activity client: auto-open rules", () => {
  it("opens the panel once per invocation for the current session, and never focuses", async () => {
    const fixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const client = createActivityClient(fixture.context);
    await client.ready;

    fixture.emit(wireEvent({ seq: 1, type: "invocation_started" }));
    fixture.emit(wireEvent({ seq: 2, type: "process_started", pid: 42 }));
    fixture.emit(wireEvent({ seq: 3, type: "assistant_chunk", delta: "x" }));

    expect(fixture.panel.open).toHaveBeenCalledTimes(1);
    expect(fixture.panel.open).toHaveBeenCalledWith("opencode-acp-client.vibe-activity");
    expect(fixture.panel.focus).not.toHaveBeenCalled();
  });

  it("does not auto-open for a different session", async () => {
    const fixture = createTuiFixture({ route: { type: "session", sessionID: "ses-other" } });
    const client = createActivityClient(fixture.context);
    await client.ready;

    fixture.emit(wireEvent({ seq: 1, type: "invocation_started" }));
    expect(fixture.panel.open).not.toHaveBeenCalled();
  });

  it("does not auto-open on the home route", async () => {
    const fixture = createTuiFixture({ route: { type: "home" } });
    const client = createActivityClient(fixture.context);
    await client.ready;

    fixture.emit(wireEvent({ seq: 1, type: "invocation_started" }));
    expect(fixture.panel.open).not.toHaveBeenCalled();
  });

  it("honours options.autoOpen === false", async () => {
    const fixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const client = createActivityClient(fixture.context, { autoOpen: false });
    await client.ready;

    fixture.emit(wireEvent({ seq: 1, type: "invocation_started" }));
    expect(fixture.panel.open).not.toHaveBeenCalled();
  });
});

describe("activity client: per-invocation models and selection", () => {
  function twoInvocations() {
    return createTuiFixture({
      route: { type: "session", sessionID: "ses-1" },
      summaries: [
        invocationSummary({ invocationId: "inv-a", startedAt: 1_000 }),
        invocationSummary({ invocationId: "inv-b", startedAt: 2_000 }),
      ],
      snapshots: {
        "inv-a": snapshot("inv-a", 1, [
          wireEvent({ invocationId: "inv-a", seq: 1, type: "assistant_chunk", delta: "A" }),
        ]),
        "inv-b": snapshot("inv-b", 1, [
          wireEvent({ invocationId: "inv-b", seq: 1, type: "assistant_chunk", delta: "B" }),
        ]),
      },
    });
  }

  it("keeps invocations isolated and respects a manual selection", async () => {
    const fixture = twoInvocations();
    const client = createActivityClient(fixture.context);
    await client.ready;

    expect(client.state().invocations).toHaveLength(2);
    // Newest running invocation of the current session is selected by default.
    expect(client.state().selected?.invocationId).toBe("inv-b");

    client.select("inv-a");
    expect(client.state().selected?.assistant).toBe("A");

    // A live event for another invocation must not steal a manual selection.
    fixture.emit(
      wireEvent({ invocationId: "inv-b", seq: 2, type: "assistant_chunk", delta: "B2" }),
    );
    expect(client.state().selected?.invocationId).toBe("inv-a");

    client.selectRelative(1);
    expect(client.state().selected?.invocationId).toBe("inv-b");
    expect(client.state().selected?.assistant).toBe("BB2");
  });

  it("renders the selected invocation only", async () => {
    const fixture = twoInvocations();
    const client = createActivityClient(fixture.context);
    await client.ready;
    client.select("inv-a");

    const state = client.state();
    const model = state.selected;
    if (model === undefined) throw new Error("selection missing");
    const view = buildPanelView(model, {
      width: 100,
      now: 4_000,
      invocations: state.invocations,
      historyExpired: state.historyExpired,
      keybindConflict: state.keybindConflict,
    });
    expect(view.lines.join("\n")).toContain("A");
    expect(view.lines.join("\n")).toContain("Invocations (2):");
    expect(view.lines.join("\n")).not.toContain("BB2");
  });
});

describe("activity client: history expiry, cleanup and close", () => {
  it("notes expired history via the latest snapshot", async () => {
    const fixture = createTuiFixture({
      summaries: [invocationSummary({ invocationId: "inv-1", lastSeq: 200 })],
      snapshots: {
        "inv-1": snapshot("inv-1", 200, [
          wireEvent({ seq: 190, type: "assistant_chunk", delta: "tail" }),
        ]),
      },
    });
    const client = createActivityClient(fixture.context);
    await client.ready;

    const state = client.state();
    expect(state.historyExpired).toBe(true);
    if (state.selected === undefined) throw new Error("selection missing");
    const view = buildPanelView(state.selected, {
      width: 100,
      now: 2_000,
      invocations: state.invocations,
      historyExpired: state.historyExpired,
      keybindConflict: state.keybindConflict,
    });
    expect(view.lines.join("\n")).toContain("history expired");
  });

  it("unsubscribes on dispose, ignores later events and is idempotent", async () => {
    const fixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const client = createActivityClient(fixture.context);
    await client.ready;

    client.dispose();
    expect(fixture.unsubscribed()).toBe(1);

    fixture.emit(wireEvent({ seq: 5, type: "assistant_chunk", delta: "late" }));
    expect(client.state().invocations).toHaveLength(0);

    client.dispose();
    expect(fixture.unsubscribed()).toBe(1);
  });

  it("close releases the panel without any RPC or cancel path", async () => {
    const fixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const client = createActivityClient(fixture.context);
    await client.ready;

    const callsBefore = [...fixture.calls];
    closePanel(fixture.panel);

    expect(fixture.panel.close).toHaveBeenCalledTimes(1);
    expect(fixture.calls).toEqual([...callsBefore, "panel.close"]);
    expect("cancel" in client).toBe(false);
    expect("abort" in client).toBe(false);
  });

  it("keeps live events flowing for an invocation started after the replay", async () => {
    const fixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const client = createActivityClient(fixture.context);
    await client.ready;

    fixture.emit(wireEvent({ invocationId: "inv-new", seq: 1, type: "invocation_started" }));
    fixture.emit(
      wireEvent({ invocationId: "inv-new", seq: 2, type: "assistant_chunk", delta: "fresh" }),
    );

    expect(client.state().selected?.invocationId).toBe("inv-new");
    expect(client.state().selected?.assistant).toBe("fresh");
    expect(fixture.panel.open).toHaveBeenCalledTimes(1);
  });
});

describe("activity client: coalesced notify (perf C7/C10)", () => {
  function twoInvocations() {
    return createTuiFixture({
      route: { type: "session", sessionID: "ses-1" },
      summaries: [
        invocationSummary({ invocationId: "inv-a", startedAt: 1_000 }),
        invocationSummary({ invocationId: "inv-b", startedAt: 2_000 }),
      ],
      snapshots: {
        "inv-a": snapshot("inv-a", 1, [
          wireEvent({ invocationId: "inv-a", seq: 1, type: "assistant_chunk", delta: "A" }),
        ]),
        "inv-b": snapshot("inv-b", 1, [
          wireEvent({ invocationId: "inv-b", seq: 1, type: "assistant_chunk", delta: "B" }),
        ]),
      },
    });
  }

  it("batches N wire events in one task into exactly one listener notification", async () => {
    const fixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const client = createActivityClient(fixture.context);
    await client.ready;

    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);
    let chunks = "";
    for (let seq = 1; seq <= 12; seq += 1) {
      chunks += `${seq},`;
      fixture.emit(wireEvent({ seq, type: "assistant_chunk", delta: `${seq},` }));
    }
    // Nothing renders synchronously: the render is owed, not performed per event.
    expect(listener).toHaveBeenCalledTimes(0);

    await flushNotify();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(client.state().selected?.assistant).toBe(chunks);
    unsubscribe();
  });

  it("keeps the model current while skipping notify for non-selected invocations", async () => {
    const fixture = twoInvocations();
    const client = createActivityClient(fixture.context);
    await client.ready;
    client.select("inv-a");

    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);
    fixture.emit(
      wireEvent({ invocationId: "inv-b", seq: 2, type: "assistant_chunk", delta: "B2" }),
    );
    fixture.emit(
      wireEvent({ invocationId: "inv-b", seq: 3, type: "tool_started", toolCallId: "t1", title: "edit" }),
    );
    fixture.emit(wireEvent({ invocationId: "inv-b", seq: 4, type: "usage_updated", contextUsed: 5, contextSize: 100 }));

    await flushNotify();
    expect(listener).toHaveBeenCalledTimes(0);

    // The skipped events still landed in the model, unnotified.
    fixture.emit(
      wireEvent({ invocationId: "inv-b", seq: 5, type: "assistant_chunk", delta: "B5" }),
    );
    await flushNotify();
    expect(listener).toHaveBeenCalledTimes(0);

    // An event for the selected invocation still notifies exactly once.
    fixture.emit(
      wireEvent({ invocationId: "inv-a", seq: 2, type: "assistant_chunk", delta: "A2" }),
    );
    await flushNotify();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(client.state().selected?.assistant).toBe("AA2");
    unsubscribe();
  });

  it("notifies immediately when a previously non-notified invocation is selected", async () => {
    const fixture = twoInvocations();
    const client = createActivityClient(fixture.context);
    await client.ready;
    client.select("inv-a");

    const seen: Array<string | undefined> = [];
    const unsubscribe = client.subscribe(() => {
      seen.push(client.state().selected?.assistant);
    });
    fixture.emit(
      wireEvent({ invocationId: "inv-b", seq: 2, type: "assistant_chunk", delta: "B2" }),
    );
    fixture.emit(
      wireEvent({ invocationId: "inv-b", seq: 3, type: "assistant_chunk", delta: "B3" }),
    );
    await flushNotify();
    expect(seen).toHaveLength(0);

    // Switching selection renders inv-b's latest state, not its stale snapshot.
    client.select("inv-b");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe("BB2B3");
    unsubscribe();
  });

  it("reads the route session once per route change instead of once per event", async () => {
    const fixture = createTuiFixture({
      route: { type: "session", sessionID: "ses-1" },
      summaries: [invocationSummary({ invocationId: "inv-a", lastSeq: 1 })],
      snapshots: {
        "inv-a": snapshot("inv-a", 1, [
          wireEvent({ invocationId: "inv-a", seq: 1, type: "assistant_chunk", delta: "A" }),
        ]),
      },
    });
    const client = createActivityClient(fixture.context);
    await client.ready;
    const current = vi.mocked(fixture.context.ui.router.current);
    current.mockClear();
    // The replayed inv-a event already auto-opened for ses-1.
    const openedBefore = fixture.panel.open.mock.calls.length;

    for (let seq = 2; seq <= 21; seq += 1) {
      fixture.emit(
        wireEvent({ invocationId: "inv-a", seq, type: "assistant_chunk", delta: "." }),
      );
    }
    await flushNotify();
    expect(current).toHaveBeenCalledTimes(0);

    // Route change: the first event of the new session re-reads the route once,
    // and the new session's invocation is selected and auto-opened.
    fixture.setRoute({ type: "session", sessionID: "ses-2" });
    for (let seq = 1; seq <= 5; seq += 1) {
      fixture.emit(
        wireEvent({
          invocationId: "inv-b",
          opencodeSessionID: "ses-2",
          seq,
          type: "assistant_chunk",
          delta: "y",
        }),
      );
    }
    await flushNotify();
    expect(current).toHaveBeenCalledTimes(1);
    expect(fixture.panel.open.mock.calls.length).toBe(openedBefore + 1);
    expect(client.state().selected?.invocationId).toBe("inv-b");
  });

  it("gives the same state batched as one flush per event, seq guard intact", async () => {
    // seq 2 is delivered twice: the duplicate must be dropped in both modes.
    const events: ActivityEvent[] = [
      wireEvent({ seq: 1, type: "invocation_started" }),
      wireEvent({ seq: 2, type: "assistant_chunk", delta: "one " }),
      wireEvent({ seq: 2, type: "assistant_chunk", delta: "DUPLICATE" }),
      wireEvent({ seq: 3, type: "plan_updated", entries: [{ content: "step", status: "in_progress", priority: "medium" }] }),
      wireEvent({ seq: 4, type: "assistant_chunk", delta: "two" }),
      wireEvent({ seq: 5, type: "usage_updated", contextUsed: 7, contextSize: 100 }),
    ];

    const batchedFixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const batched = createActivityClient(batchedFixture.context);
    await batched.ready;
    const batchedListener = vi.fn();
    batched.subscribe(batchedListener);
    for (const event of events) batchedFixture.emit(event);
    await flushNotify();

    const sequentialFixture = createTuiFixture({ route: { type: "session", sessionID: "ses-1" } });
    const sequential = createActivityClient(sequentialFixture.context);
    await sequential.ready;
    for (const event of events) {
      sequentialFixture.emit(event);
      await flushNotify();
    }

    expect(batchedListener).toHaveBeenCalledTimes(1);
    expect(batched.state().selected?.lastSeq).toBe(5);
    expect(batched.state().selected?.assistant).toBe("one two");
    expect(renderedState(batched)).toEqual(renderedState(sequential));
  });
});
