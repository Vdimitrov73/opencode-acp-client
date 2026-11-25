import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "opencode-acp-client/vibe";
import {
  ActivityStore,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_INVOCATIONS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_RETENTION_MS,
  DEFAULT_SWEEP_INTERVAL_MS,
} from "../../src/activity/store.js";
import { createManualTimers } from "../helpers/manual-timers.js";

const ACTIVITY_SRC = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "src",
  "activity",
);

interface StoreHarness {
  readonly store: ActivityStore;
  readonly manual: ReturnType<typeof createManualTimers>;
}

function createStore(
  options: ConstructorParameters<typeof ActivityStore>[0] = {},
): StoreHarness {
  const manual = createManualTimers();
  const store = new ActivityStore({
    timers: manual.timers,
    now: manual.now,
    ...options,
  });
  return { store, manual };
}

function chunkEvent(
  delta: string,
  invocationId = "inv_1",
  at = 1,
): ActivityEvent {
  return { invocationId, at, type: "assistant_chunk", delta };
}

function begun(store: ActivityStore, id = "inv_1", opencodeSessionID = "ses_1"): void {
  store.begin({ invocationId: id, opencodeSessionID });
}

describe("ActivityStore: seq assigned at append", () => {
  it("starts at 1, increases by one per append and is visible in the wire event", () => {
    const { store } = createStore();
    begun(store);

    const first = store.append("inv_1", { invocationId: "inv_1", at: 1, type: "invocation_started" });
    const second = store.append("inv_1", chunkEvent("a"));
    const third = store.append("inv_1", chunkEvent("b"));

    expect(first?.seq).toBe(1);
    expect(second?.seq).toBe(2);
    expect(third?.seq).toBe(3);
    expect(first?.opencodeSessionID).toBe("ses_1");
    expect(store.snapshot("inv_1")?.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(store.snapshot("inv_1")?.invocation.lastSeq).toBe(3);
  });

  it("tags the wire event with the record's own id and session, not the caller's", () => {
    const { store } = createStore();
    begun(store, "inv_real", "ses_real");

    const wire = store.append(
      "inv_real",
      { invocationId: "inv_spoofed", at: 1, sessionId: "acp_session", type: "prompt_submitted" },
    );

    expect(wire?.invocationId).toBe("inv_real");
    expect(wire?.opencodeSessionID).toBe("ses_real");
  });

  it("returns null for an unknown invocation and never creates a record", () => {
    const { store } = createStore();
    expect(store.append("missing", chunkEvent("a", "missing"))).toBeNull();
    expect(store.listInvocations()).toEqual([]);
  });

  it("exposes lastSeq 0 for a freshly begun invocation", () => {
    const { store } = createStore();
    begun(store);
    expect(store.snapshot("inv_1")?.invocation).toMatchObject({
      invocationId: "inv_1",
      lastSeq: 0,
      closed: false,
      status: "running",
    });
  });
});

describe("ActivityStore: ring cap", () => {
  it("keeps only the newest 200 events and reports the true lastSeq", () => {
    expect(DEFAULT_MAX_EVENTS).toBe(200);
    const { store } = createStore();
    begun(store);

    for (let index = 0; index < 250; index += 1) {
      store.append("inv_1", chunkEvent(`event-${index}`));
    }

    const snapshot = store.snapshot("inv_1");
    if (snapshot === null) throw new Error("snapshot missing");
    expect(snapshot.events).toHaveLength(200);
    expect(snapshot.events[0]?.seq).toBe(51);
    expect(snapshot.events[199]?.seq).toBe(250);
    expect(snapshot.invocation.lastSeq).toBe(250);
    expect(store.eventsAfter("inv_1", 249).map((event) => event.seq)).toEqual([250]);
  });
});

describe("ActivityStore: closed flag", () => {
  it("closes on completed and drops later appends (late notifications)", () => {
    const { store } = createStore();
    begun(store);
    store.append("inv_1", chunkEvent("before"));
    const terminal = store.append("inv_1", {
      invocationId: "inv_1",
      at: 2,
      type: "completed",
      stopReason: "end_turn",
    });

    expect(terminal?.type).toBe("completed");
    expect(store.snapshot("inv_1")?.invocation).toMatchObject({
      closed: true,
      status: "completed",
    });

    const late = store.append("inv_1", chunkEvent("late"));
    expect(late).toBeNull();
    expect(store.snapshot("inv_1")?.events).toHaveLength(2);
    expect(store.setStatus("inv_1", "running")).toBe(false);
  });

  it("accepts cancelled as the terminal event and drops post-cancel updates", () => {
    const { store } = createStore();
    begun(store);
    store.append("inv_1", { invocationId: "inv_1", at: 1, type: "prompt_submitted" });
    store.append("inv_1", { invocationId: "inv_1", at: 2, type: "cancelled" });

    expect(store.append("inv_1", chunkEvent("late after cancel"))).toBeNull();
    expect(store.snapshot("inv_1")?.invocation.status).toBe("cancelled");
  });

  it("tolerates the w3 diff-update-before-tool_completed sequence", () => {
    const { store } = createStore();
    begun(store);
    store.append("inv_1", {
      invocationId: "inv_1",
      at: 1,
      type: "tool_updated",
      toolCallId: "tc_1",
      status: "completed",
      diff: {
        path: "src/a.ts",
        oldText: "a\n",
        newText: "b\n",
        added: 1,
        removed: 1,
      },
    });
    const completed = store.append("inv_1", {
      invocationId: "inv_1",
      at: 2,
      type: "tool_completed",
      toolCallId: "tc_1",
    });

    expect(completed?.type).toBe("tool_completed");
    expect(store.snapshot("inv_1")?.invocation.closed).toBe(false);
  });

  it("explicit close() seals the record and later appends are dropped", () => {
    const { store } = createStore();
    begun(store);
    expect(store.close("inv_1", "failed")).toBe(true);
    expect(store.close("inv_1", "failed")).toBe(false);
    expect(store.append("inv_1", chunkEvent("late"))).toBeNull();
    expect(store.snapshot("inv_1")?.invocation.status).toBe("failed");
  });
});

describe("ActivityStore: retention", () => {
  it("keeps DEFAULT_RETENTION_MS at 15 minutes", () => {
    expect(DEFAULT_RETENTION_MS).toBe(15 * 60_000);
  });

  it("sweeps a closed invocation after 15 min but never an active one", () => {
    const { store, manual } = createStore();
    begun(store, "closed");
    store.append("closed", { invocationId: "closed", at: 1, type: "completed", stopReason: "end_turn" });
    begun(store, "active");
    store.append("active", chunkEvent("still running", "active"));

    manual.advance(DEFAULT_RETENTION_MS + 1);
    manual.fireDelay(DEFAULT_SWEEP_INTERVAL_MS);

    expect(store.has("closed")).toBe(false);
    expect(store.has("active")).toBe(true);
    expect(store.listInvocations().map((entry) => entry.invocationId)).toEqual(["active"]);
  });

  it("does not sweep a closed invocation before the retention window", () => {
    const { store, manual } = createStore();
    begun(store, "closed");
    store.append("closed", { invocationId: "closed", at: 1, type: "cancelled" });

    manual.advance(DEFAULT_RETENTION_MS - 1);
    manual.fireDelay(DEFAULT_SWEEP_INTERVAL_MS);

    expect(store.has("closed")).toBe(true);
  });

  it("re-arms the sweeper only while records remain", () => {
    const { store, manual } = createStore();
    begun(store, "closed");
    store.append("closed", { invocationId: "closed", at: 1, type: "cancelled" });
    expect(manual.pendingCount()).toBe(1);

    manual.advance(DEFAULT_RETENTION_MS + 1);
    manual.fireDelay(DEFAULT_SWEEP_INTERVAL_MS);
    expect(store.size).toBe(0);
    expect(manual.pendingCount()).toBe(0);
  });

  it("clears the sweeper and every payload on dispose", () => {
    const { store, manual } = createStore();
    begun(store);
    store.append("inv_1", chunkEvent("payload"));
    expect(manual.pendingCount()).toBe(1);

    store.dispose();
    expect(manual.pendingCount()).toBe(0);
    expect(store.size).toBe(0);
    expect(store.totalBytesApprox).toBe(0);
  });
});

describe("ActivityStore: invocation count bound", () => {
  it("locks 50 retained invocations", () => {
    expect(DEFAULT_MAX_INVOCATIONS).toBe(50);
  });

  it("evicts the oldest closed invocation first and keeps active ones", () => {
    const { store } = createStore({ maxInvocations: 2 });
    begun(store, "a");
    store.append("a", { invocationId: "a", at: 1, type: "cancelled" });
    begun(store, "b");
    store.append("b", { invocationId: "b", at: 1, type: "cancelled" });
    begun(store, "c");

    expect(store.listInvocations().map((entry) => entry.invocationId)).toEqual(["b", "c"]);
  });

  it("never evicts an active invocation by count", () => {
    const { store } = createStore({ maxInvocations: 1 });
    begun(store, "a");
    begun(store, "b");
    expect(store.listInvocations().map((entry) => entry.invocationId)).toEqual(["a", "b"]);
  });
});

describe("ActivityStore: byte budget", () => {
  it("locks the 32 MiB default", () => {
    expect(DEFAULT_MAX_TOTAL_BYTES).toBe(32 * 1024 * 1024);
  });

  it("evicts the oldest closed invocation when the budget is exceeded", () => {
    const { store } = createStore({ maxTotalBytes: 2_000 });
    begun(store, "old");
    store.append("old", chunkEvent("x".repeat(1_000), "old"));
    store.append("old", { invocationId: "old", at: 2, type: "completed", stopReason: "end_turn" });

    begun(store, "new");
    store.append("new", chunkEvent("y".repeat(1_000), "new"));

    expect(store.has("old")).toBe(false);
    expect(store.has("new")).toBe(true);
    expect(store.snapshot("new")?.events).toHaveLength(1);
    expect(store.totalBytesApprox).toBeLessThanOrEqual(2_000);
  });

  it("trims the oldest events of an active invocation, keeping the newest", () => {
    const { store } = createStore({ maxTotalBytes: 100 });
    begun(store);
    store.append("inv_1", chunkEvent("a".repeat(1_000)));
    store.append("inv_1", chunkEvent("b".repeat(1_000)));
    store.append("inv_1", chunkEvent("c".repeat(1_000)));

    const snapshot = store.snapshot("inv_1");
    if (snapshot === null) throw new Error("snapshot missing");
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.events[0]?.seq).toBe(3);
    expect(snapshot.invocation.lastSeq).toBe(3);
  });
});

describe("ActivityStore: queries", () => {
  it("eventsAfter returns only newer seqs and 0 means from the start", () => {
    const { store } = createStore();
    begun(store);
    store.append("inv_1", chunkEvent("a"));
    store.append("inv_1", chunkEvent("b"));
    store.append("inv_1", chunkEvent("c"));

    expect(store.eventsAfter("inv_1", 0).map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(store.eventsAfter("inv_1", 1).map((event) => event.seq)).toEqual([2, 3]);
    expect(store.eventsAfter("inv_1", 3)).toEqual([]);
    expect(store.eventsAfter("missing", 0)).toEqual([]);
    expect(store.snapshot("missing")).toBeNull();
  });

  it("lists summaries in insertion order and latestState most active first", () => {
    const { store } = createStore();
    begun(store, "older");
    store.append("older", chunkEvent("a", "older"));
    begun(store, "newer");
    store.append("newer", chunkEvent("b", "newer"));
    store.append("newer", chunkEvent("c", "newer"));

    expect(store.listInvocations().map((entry) => entry.invocationId)).toEqual([
      "older",
      "newer",
    ]);
    expect(store.latestState().map((entry) => entry.invocationId)).toEqual([
      "newer",
      "older",
    ]);
    expect(store.latestState()[0]).toEqual({
      invocationId: "newer",
      opencodeSessionID: "ses_1",
      status: "running",
      startedAt: 0,
      lastSeq: 2,
      closed: false,
    });
  });

  it("begin is idempotent and refreshes acpSessionId without resetting startedAt", () => {
    const { store, manual } = createStore();
    begun(store, "inv_1", "ses_first");
    manual.advance(10);
    const summary = store.begin({
      invocationId: "inv_1",
      opencodeSessionID: "ses_first",
      acpSessionId: "acp_1",
      status: "cancelling",
    });

    expect(summary.startedAt).toBe(0);
    expect(summary.status).toBe("cancelling");
    expect(store.listInvocations()).toHaveLength(1);
    expect(store.setStatus("inv_1", "running")).toBe(true);
    expect(store.snapshot("inv_1")?.invocation.status).toBe("running");
  });

  it("records the ACP session id from a session_created event", () => {
    const { store } = createStore();
    begun(store);
    store.append("inv_1", {
      invocationId: "inv_1",
      at: 1,
      type: "session_created",
      sessionId: "acp-session-1",
      cwd: "/tmp/project",
    });

    const snapshot = store.snapshot("inv_1");
    expect(snapshot?.events[0]).toMatchObject({ sessionId: "acp-session-1" });
  });
});

describe("ActivityStore: sanitize at append", () => {
  it("stores redacted, ANSI-free and capped payloads", () => {
    const { store } = createStore();
    begun(store);
    const dirty = `\u001B[31msecret token=supersecretvalue ${"z".repeat(4_500)}`;
    const wire = store.append("inv_1", chunkEvent(dirty));

    if (wire === null) throw new Error("append returned null");
    expect(wire.delta).not.toContain("\u001B");
    expect(wire.delta).not.toContain("supersecretvalue");
    expect(wire.delta).toContain("[redacted]");
    expect(wire.delta.length).toBeLessThanOrEqual(4_000);
    expect(store.snapshot("inv_1")?.events[0]).toEqual(wire);
  });

  it("drops undeclared properties before they reach the ring", () => {
    const { store } = createStore();
    begun(store);
    const injected = {
      ...chunkEvent("a"),
      thoughtText: "must never be stored",
      severity: "error",
    } as ActivityEvent;
    const wire = store.append("inv_1", injected);

    expect(wire).not.toBeNull();
    expect(wire).not.toHaveProperty("thoughtText");
    expect(wire).not.toHaveProperty("severity");
  });
});

describe("ActivityStore: zero disk", () => {
  it("src/activity never imports fs or writes files", () => {
    const files = readdirSync(ACTIVITY_SRC).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(3);
    const forbidden = [
      /node:fs/,
      /\bwriteFile/,
      /\bappendFile/,
      /\bcreateWriteStream/,
      /storage\.store/,
    ];
    for (const name of files) {
      const source = readFileSync(join(ACTIVITY_SRC, name), "utf8");
      for (const pattern of forbidden) {
        expect(source, `${name} must not persist activity data`).not.toMatch(pattern);
      }
    }
  });
});
