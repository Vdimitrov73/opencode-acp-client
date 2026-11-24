/**
 * Debug repro tests for plan 20261124-win-tui-debug, symptom A:
 * duplicated "notice [info] Context usage / N of M context tokens" lines on
 * both platforms.
 *
 * Intended semantics (docs/acp-compatibility.md:61 says usage_update is
 * "implemented: records usage"; ViewState.usage exists at
 * src/core/state.ts:188): a usage_update must RECORD the latest usage in the
 * ephemeral ViewState.usage field and keep at most ONE replaceable usage
 * notice in the conversation.
 *
 * Current behavior under test (src/state/reducer.ts:798-819 applyUsage ->
 * appendNotice at 273-288, case "usage_update" at 957-958 and case "notice"
 * at 959-964): every usage_update/notice APPENDS a new permanent notice
 * segment with a fresh sequence id (`notice:${sequence}`) and never touches
 * state.usage, so N updates render N identical lines. These tests assert the
 * intended semantics and FAIL against the current reducer.
 */

import { describe, expect, it } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { NoticeSegment, Segment, ViewState } from "../../src/core/index.js";
import { createStateStore, type StateStore } from "../../src/state/index.js";

function freshStore(): StateStore {
  let tick = 0;
  return createStateStore({ projectDir: "/project", now: () => 1_000 + tick++ });
}

function allSegments(state: ViewState): readonly Segment[] {
  return [
    ...state.conversation.finalized.flatMap((entry) => entry.segments),
    ...(state.conversation.tail?.segments ?? []),
  ];
}

function usageNotices(state: ViewState): readonly NoticeSegment[] {
  return allSegments(state).filter(
    (segment): segment is NoticeSegment =>
      segment.kind === "notice" && segment.title === "Context usage",
  );
}

const usageUpdate = (used: number, size: number): SessionUpdate =>
  ({
    sessionUpdate: "usage_update",
    used,
    size,
  }) as SessionUpdate;

const usageNotice = (used: number, size: number): SessionUpdate =>
  ({
    sessionUpdate: "notice",
    severity: "info",
    title: "Context usage",
    description: `${used} of ${size} context tokens`,
  }) as SessionUpdate;

describe("debug 20261124 symptom A: duplicate usage notices", () => {
  it("one usage_update plus one notice with the same usage render as ONE usage line", () => {
    const store = freshStore();
    // vibe 3.1.2 emits usage both as usage_update and as a notice for the
    // same turn; the view must show a single usage status, not a pair.
    store.applyUpdate("s1", usageUpdate(120_000, 940_000));
    store.applyUpdate("s1", usageNotice(120_000, 940_000));

    const state = store.getState();
    expect(usageNotices(state)).toHaveLength(1);
    expect(state.usage).not.toBeNull();
    expect(state.errors).toEqual([]);
  });

  it("repeated usage_update notifications replace the usage line instead of appending", () => {
    const store = freshStore();
    // vibe sends usage_update several times per turn (before and after the
    // assistant reply); each must update the same ephemeral status.
    for (const used of [1_000, 50_000, 120_000, 120_000, 121_000]) {
      store.applyUpdate("s1", usageUpdate(used, 940_000));
    }

    const state = store.getState();
    expect(usageNotices(state)).toHaveLength(1);
    expect(state.usage).not.toBeNull();
    expect(state.errors).toEqual([]);
  });

  it("a single usage_update records state.usage instead of only appending a notice", () => {
    const store = freshStore();
    store.applyUpdate("s1", usageUpdate(120_000, 940_000));

    const state = store.getState();
    // The ephemeral status field must carry the latest usage; today
    // applyUsage never writes it (reducer.ts:798-819), only appendNotice.
    expect(state.usage).not.toBeNull();
    expect(usageNotices(state).length).toBeLessThanOrEqual(1);
  });

  it("contrast: repeated text chunks with one messageId upsert into a single segment (no duplication)", () => {
    const store = freshStore();
    const chunk = (text: string): SessionUpdate => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
      messageId: "msg-1",
    });
    store.applyUpdate("s1", chunk("Hello, "));
    store.applyUpdate("s1", chunk("world"));

    const texts = allSegments(store.getState()).filter(
      (segment) => segment.kind === "text",
    );
    expect(texts).toHaveLength(1);
  });
});

describe("debug 20261124 symptom A: ephemeral usage status", () => {
  it("increasing usage replaces the previous line (0 -> 9029 shows only the latest)", () => {
    const store = freshStore();
    // Catches a regression where each report appends instead of replacing:
    // 0 is a real value vibe sends before the first reply.
    store.applyUpdate("s1", usageUpdate(0, 940_000));
    store.applyUpdate("s1", usageUpdate(9_029, 940_000));

    const notices = usageNotices(store.getState());
    expect(notices).toHaveLength(1);
    expect(notices[0]?.description).toBe("9029 of 940000 context tokens");
    expect(store.getState().usage).toEqual({
      contextUsed: 9_029,
      contextSize: 940_000,
      cost: null,
    });
  });

  it("non-usage notices stay append-only (they are distinct events)", () => {
    const store = freshStore();
    store.applyUpdate("s1", {
      sessionUpdate: "notice",
      severity: "info",
      title: "Debug notice",
      description: "first",
    });
    store.applyUpdate("s1", {
      sessionUpdate: "notice",
      severity: "info",
      title: "Debug notice",
      description: "second",
    });

    const notices = allSegments(store.getState()).filter(
      (segment): segment is NoticeSegment => segment.kind === "notice",
    );
    expect(notices).toHaveLength(2);
    expect(notices.map((notice) => notice.description)).toEqual([
      "first",
      "second",
    ]);
    expect(store.getState().usage).toBeNull();
  });

  it("stop and cancel notices are unaffected by the usage status", () => {
    const store = freshStore();
    store.applyUpdate("s1", usageUpdate(9_029, 940_000));
    store.finishTurn("max_tokens");

    const afterStop = usageNotices(store.getState());
    expect(afterStop).toHaveLength(1);
    const stopTitles = allSegments(store.getState())
      .filter((segment) => segment.kind === "notice")
      .map((segment) => (segment.kind === "notice" ? segment.title : ""));
    expect(stopTitles).toContain("Stopped: token limit reached");

    const cancelStore = freshStore();
    cancelStore.applyUpdate("s1", usageUpdate(1_000, 940_000));
    cancelStore.applyUpdate("s1", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "partial" },
      messageId: "msg-1",
    });
    cancelStore.cancel();

    const cancelTitles = allSegments(cancelStore.getState())
      .filter((segment) => segment.kind === "notice")
      .map((segment) => (segment.kind === "notice" ? segment.title : ""));
    expect(cancelTitles).toContain("Turn cancelled");
    expect(usageNotices(cancelStore.getState())).toHaveLength(1);
  });

  it("an unknown variant after usage is audited without disturbing the usage status", () => {
    const store = freshStore();
    store.applyUpdate("s1", usageUpdate(9_029, 940_000));
    store.applyUpdate("s1", { sessionUpdate: "future_variant", payload: 1 });

    const state = store.getState();
    expect(state.errors).toEqual([]);
    expect(state.unknownUpdates.map((record) => record.tag)).toEqual([
      "future_variant",
    ]);
    expect(usageNotices(state)).toHaveLength(1);
    expect(state.usage).not.toBeNull();
  });
});
