import { describe, expect, it, vi } from "vitest";
import type { PendingPermission } from "opencode-acp-client/vibe";
import {
  createPermissionBridge,
  DEFAULT_PERMISSION_TIMEOUT_MS,
  mapPermissionRequest,
  toAssertInput,
} from "../../src/permission-bridge.js";
import { createManualTimers } from "../helpers/manual-timers.js";

const CONTEXT = {
  sessionID: "ses_test",
  agent: "build",
  messageID: "msg_1",
  id: "call_1",
};

function request(overrides: Partial<{ title: string; name: string; kind: string }> = {}): PendingPermission {
  return {
    id: "req_1",
    sessionId: "sess-acp-1",
    toolCall: {
      toolCallId: "tc-1",
      title: overrides.title ?? "Edit src/app.ts",
      name: overrides.name ?? "edit",
      kind: overrides.kind ?? "edit",
    },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ],
    dangerous: true,
    receivedAt: 0,
  } as PendingPermission;
}

describe("mapPermissionRequest (locked table)", () => {
  it.each([
    ["read", "read"],
    ["edit", "edit"],
    ["write", "edit"],
    ["delete", "edit"],
    ["move", "edit"],
    ["execute", "shell"],
  ])("maps kind %s to action %s with the request title as resource", (kind, action) => {
    const mapping = mapPermissionRequest(request({ kind, title: `do ${kind}` }));
    expect(mapping).toEqual({ action, resources: [`do ${kind}`] });
  });

  it.each(["search", "think", "fetch", "switch_mode", "other", "brand_new_kind", ""])(
    "fails closed for kind '%s' (null = deny without asking)",
    (kind) => {
      expect(mapPermissionRequest(request({ kind }))).toBeNull();
    },
  );

  it("falls back to the tool name when the title is blank", () => {
    const mapping = mapPermissionRequest(request({ kind: "execute", title: "   ", name: "shell" }));
    expect(mapping).toEqual({ action: "shell", resources: ["shell"] });
  });

  it("returns null when neither title nor name carries a resource", () => {
    expect(mapPermissionRequest(request({ kind: "read", title: " ", name: "" }))).toBeNull();
  });
});

describe("toAssertInput", () => {
  it("carries the full identity, save: [] and the metadata contract", () => {
    const pending = request({ kind: "execute", title: "Execute: rm -rf build" });
    const mapping = mapPermissionRequest(pending);
    if (mapping === null) throw new Error("expected a mapping");

    expect(toAssertInput(pending, mapping, CONTEXT)).toEqual({
      sessionID: "ses_test",
      agent: "build",
      action: "shell",
      resources: ["Execute: rm -rf build"],
      save: [],
      metadata: {
        requestId: "req_1",
        acpSessionId: "sess-acp-1",
        toolCallId: "tc-1",
        tool: "edit",
        title: "Execute: rm -rf build",
        kind: "execute",
        dangerous: true,
      },
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    });
  });
});

describe("createPermissionBridge", () => {
  it("maps a resolved assert to allow_once", async () => {
    const assert = vi.fn(async () => undefined);
    const bridge = createPermissionBridge({ assert, context: CONTEXT, signal: new AbortController().signal });
    await expect(bridge(request())).resolves.toEqual({ kind: "allow_once" });
    expect(assert).toHaveBeenCalledTimes(1);
    expect(assert.mock.calls[0]?.[0]).toMatchObject({ action: "edit", save: [], sessionID: "ses_test" });
  });

  it("maps a rejected assert (OpenCode deny / Tool.Error) to deny", async () => {
    const assert = vi.fn(async () => {
      throw new Error("rejected by user");
    });
    const bridge = createPermissionBridge({ assert, context: CONTEXT, signal: new AbortController().signal });
    await expect(bridge(request())).resolves.toEqual({ kind: "deny" });
  });

  it("maps a synchronously throwing assert to deny", async () => {
    const bridge = createPermissionBridge({
      assert: () => {
        throw new Error("boom");
      },
      context: CONTEXT,
      signal: new AbortController().signal,
    });
    await expect(bridge(request())).resolves.toEqual({ kind: "deny" });
  });

  it("denies an unmapped kind WITHOUT calling assert", async () => {
    const assert = vi.fn(async () => undefined);
    const bridge = createPermissionBridge({ assert, context: CONTEXT, signal: new AbortController().signal });
    await expect(bridge(request({ kind: "think" }))).resolves.toEqual({ kind: "deny" });
    expect(assert).not.toHaveBeenCalled();
  });

  it("times out to deny after the permission timeout without touching the real clock", async () => {
    const manual = createManualTimers();
    const assert = vi.fn(() => new Promise<void>(() => undefined));
    const bridge = createPermissionBridge({
      assert,
      context: CONTEXT,
      signal: new AbortController().signal,
      timeoutMs: 300_000,
      timers: manual.timers,
    });

    const pending = bridge(request());
    expect(manual.delays()).toEqual([300_000]);
    manual.fireDelay(300_000);
    await expect(pending).resolves.toEqual({ kind: "deny" });
    expect(DEFAULT_PERMISSION_TIMEOUT_MS).toBe(300_000);
  });

  it("aborts a pending assert to deny as soon as the signal fires", async () => {
    const controller = new AbortController();
    const manual = createManualTimers();
    const bridge = createPermissionBridge({
      assert: () => new Promise<void>(() => undefined),
      context: CONTEXT,
      signal: controller.signal,
      timers: manual.timers,
    });

    const pending = bridge(request());
    controller.abort();
    await expect(pending).resolves.toEqual({ kind: "deny" });
    // The timeout timer is cleared on settle, so nothing fires later.
    expect(manual.pendingCount()).toBe(0);
  });

  it("denies immediately when the signal is already aborted (no assert)", async () => {
    const controller = new AbortController();
    controller.abort();
    const assert = vi.fn(async () => undefined);
    const bridge = createPermissionBridge({ assert, context: CONTEXT, signal: controller.signal });
    await expect(bridge(request())).resolves.toEqual({ kind: "deny" });
    expect(assert).not.toHaveBeenCalled();
  });

  it("pauses and re-arms the caller's clock through onPending/onSettled exactly once", async () => {
    const manual = createManualTimers();
    const events: string[] = [];
    const bridge = createPermissionBridge({
      assert: async () => undefined,
      context: CONTEXT,
      signal: new AbortController().signal,
      timers: manual.timers,
      onPending: () => events.push("pending"),
      onSettled: () => events.push("settled"),
    });

    await bridge(request());
    expect(events).toEqual(["pending", "settled"]);
  });

  it("does not report pending for an unmapped kind (nothing was asked)", async () => {
    const events: string[] = [];
    const bridge = createPermissionBridge({
      assert: async () => undefined,
      context: CONTEXT,
      signal: new AbortController().signal,
      onPending: () => events.push("pending"),
      onSettled: () => events.push("settled"),
    });
    await bridge(request({ kind: "other" }));
    expect(events).toEqual([]);
  });
});
