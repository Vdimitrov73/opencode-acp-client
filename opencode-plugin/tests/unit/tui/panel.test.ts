import { describe, expect, it, vi } from "vitest";

import { createPanelHandle, syncScroll } from "../../../src/tui/panel.js";
import { applyEvent, createInvocationModel } from "../../../src/tui/model.js";
import { ScrollController } from "../../../src/tui/scroll.js";
import { buildPanelView, closePanel, plain } from "../../../src/tui/view.js";
import { invocationSummary, wireEvent } from "../../helpers/tui-context.js";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { PanelHandle } from "../../../src/tui/panel.js";
import type { InvocationModel } from "../../../src/tui/model.js";
import type { ActivityEvent } from "../../../src/tui/types.js";

function model(): InvocationModel {
  return createInvocationModel(
    invocationSummary({
      invocationId: "0123456789abcdef",
      opencodeSessionID: "ses-1",
      startedAt: 1_000,
    }),
  );
}

function apply(current: InvocationModel, event: ActivityEvent): InvocationModel {
  applyEvent(current, event);
  return current;
}

function view(current: InvocationModel, width: number, historyExpired = false) {
  return buildPanelView(current, {
    width,
    now: 13_000,
    invocations: [current],
    historyExpired,
    keybindConflict: false,
  });
}

function toolSetup(current: InvocationModel): InvocationModel {
  apply(
    current,
    wireEvent({
      seq: 1,
      type: "tool_started",
      toolCallId: "t1",
      title: "edit file",
      kind: "edit",
      status: "in_progress",
    }),
  );
  apply(
    current,
    wireEvent({
      seq: 2,
      type: "tool_updated",
      toolCallId: "t1",
      status: "in_progress",
      path: "src/a.ts",
      diff: {
        path: "src/a.ts",
        oldText: "old line",
        newText: "new line\nanother",
        added: 2,
        removed: 1,
      },
    }),
  );
  return current;
}

describe("panel view: responsive layout", () => {
  it("hides diff previews in compact mode and keeps them in wide mode", () => {
    const current = toolSetup(model());
    const wide = view(current, 100).lines.join("\n");
    const narrow = view(current, 50).lines.join("\n");

    expect(wide).toContain("diff src/a.ts +2 -1");
    expect(wide).toContain("+ new line");
    expect(narrow).not.toContain("diff src/a.ts");
    expect(narrow).toContain("edit file (edit, in_progress)");
  });

  it("never exceeds the allocated panel width", () => {
    const current = apply(
      model(),
      wireEvent({
        seq: 1,
        type: "plan_updated",
        entries: [
          {
            content: "a very long plan entry that would overflow a narrow panel width",
            status: "pending",
            priority: "low",
          },
        ],
      }),
    );
    for (const width of [40, 80, 120]) {
      for (const line of view(current, width).lines) {
        expect(line.length).toBeLessThanOrEqual(width);
      }
    }
  });

  it("shows the header with invocation id, status, version, cwd and elapsed", () => {
    let current = model();
    current = apply(
      current,
      wireEvent({ seq: 1, type: "acp_initialized", protocolVersion: 1, agentName: "vibe-acp", agentVersion: "0.9.0" }),
    );
    apply(current, wireEvent({ seq: 2, type: "session_created", sessionId: "acp-1", cwd: "/tmp/proj" }));

    const wide = view(current, 100).lines.join("\n");
    expect(wide).toContain("[running] 01234567");
    expect(wide).toContain("session ses-1");
    expect(wide).toContain("Vibe vibe-acp 0.9.0");
    expect(wide).toContain("cwd /tmp/proj");
    expect(wide).toContain("elapsed 12s");

    const narrow = view(current, 50).lines.join("\n");
    expect(narrow).toContain("Vibe vibe-acp 0.9.0");
    expect(narrow).not.toContain("cwd /tmp/proj");
  });
});

describe("panel view: live sections", () => {
  it("updates the plan in place instead of appending duplicates", () => {
    let current = model();
    current = apply(
      current,
      wireEvent({
        seq: 1,
        type: "plan_updated",
        entries: [
          { content: "read", status: "in_progress", priority: "medium" },
          { content: "write", status: "pending", priority: "medium" },
        ],
      }),
    );
    current = apply(
      current,
      wireEvent({
        seq: 2,
        type: "plan_updated",
        entries: [
          { content: "read", status: "completed", priority: "medium" },
          { content: "write", status: "in_progress", priority: "medium" },
        ],
      }),
    );

    const lines = view(current, 100).lines;
    expect(lines.filter((line) => line.includes("read"))).toEqual(["  [x] read"]);
    expect(lines.filter((line) => line.includes("write"))).toEqual(["  [>] write"]);
    expect(lines).toContain("Plan:");
  });

  it("renders one deduped usage indicator with the latest values", () => {
    let current = model();
    current = apply(
      current,
      wireEvent({
        seq: 1,
        type: "usage_updated",
        contextUsed: 1_000,
        contextSize: 200_000,
        cost: { amount: 0.01, currency: "USD" },
      }),
    );
    current = apply(
      current,
      wireEvent({
        seq: 2,
        type: "usage_updated",
        contextUsed: 12_345,
        contextSize: 200_000,
        cost: null,
      }),
    );

    const lines = view(current, 100).lines.filter((line) => line.startsWith("Usage:"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("Usage: 12,345/200,000 tokens");
  });

  it("renders reasoning as a neutral line and never thought content", () => {
    let current = model();
    current = apply(
      current,
      // A hostile payload may smuggle text; it must never reach the view.
      {
        ...wireEvent({ seq: 1, type: "reasoning_activity", active: true }),
        text: "SECRET-THOUGHT-TEXT",
      } as ActivityEvent,
    );

    const rendered = view(current, 100).lines.join("\n");
    expect(rendered).toContain("Activity: Reasoning");
    expect(rendered).not.toContain("SECRET-THOUGHT-TEXT");
  });

  it("keeps permissions informational with a waiting indicator", () => {
    const current = apply(
      model(),
      wireEvent({
        seq: 1,
        type: "permission_requested",
        requestId: "r1",
        toolCallId: "t1",
        title: "write src/a.ts",
        kind: "edit",
      }),
    );

    const rendered = view(current, 100).lines.join("\n");
    expect(rendered).toContain("write src/a.ts (edit): waiting");
    expect(rendered).toContain("informational only");
    expect(rendered).not.toMatch(/approve/i);
  });

  it("collapses a completed tool (no diff preview) and lists its files in the summary", () => {
    const current = toolSetup(model());
    apply(current, wireEvent({ seq: 3, type: "tool_completed", toolCallId: "t1" }));
    apply(current, wireEvent({ seq: 4, type: "completed", stopReason: "end_turn" }));

    const rendered = view(current, 100).lines.join("\n");
    expect(rendered).toContain("edit file (edit, completed)");
    expect(rendered).not.toContain("diff src/a.ts");
    expect(rendered).toContain("Result: completed in 12s");
    expect(rendered).toContain("files: src/a.ts");
  });

  it("renders the completion summary with errors and the final response", () => {
    let current = model();
    current = apply(
      current,
      wireEvent({ seq: 1, type: "assistant_completed", text: "line one\nfinal line" }),
    );
    current = apply(current, wireEvent({ seq: 2, type: "error", message: "emit rejected" }));
    apply(current, wireEvent({ seq: 3, type: "failed", message: "boom" }));

    const lines = view(current, 100).lines;
    expect(current.status).toBe("failed");
    const rendered = lines.join("\n");
    expect(rendered).toContain("Result: failed in 12s");
    expect(rendered).toContain("error: emit rejected");
    expect(rendered).toContain("error: boom");
    expect(rendered).toContain("final response:");
    expect(rendered).toContain("    final line");
  });

  it("notes expired history in the feed", () => {
    const rendered = view(model(), 100, true).lines.join("\n");
    expect(rendered).toContain("history expired");
  });
});

describe("panel scroll controller", () => {
  it("follows new content until the user scrolls up, then resumes at the end", () => {
    const scroll = new ScrollController();
    scroll.setViewport(10);
    scroll.setTotal(100);
    expect(scroll.position()).toBe(90);
    expect(scroll.isFollowing()).toBe(true);

    scroll.up();
    expect(scroll.position()).toBe(89);
    expect(scroll.isFollowing()).toBe(false);

    // New lines arrive while scrolled up: the position stays put.
    scroll.setTotal(120);
    expect(scroll.position()).toBe(89);
    expect(scroll.isFollowing()).toBe(false);

    scroll.end();
    expect(scroll.position()).toBe(110);
    expect(scroll.isFollowing()).toBe(true);

    scroll.setTotal(140);
    expect(scroll.position()).toBe(130);
  });

  it("clamps home, page and end movement", () => {
    const scroll = new ScrollController();
    scroll.setViewport(5);
    scroll.setTotal(30);

    scroll.home();
    expect(scroll.position()).toBe(0);
    expect(scroll.isFollowing()).toBe(false);

    scroll.up();
    expect(scroll.position()).toBe(0);

    scroll.pageDown();
    expect(scroll.position()).toBe(4);

    scroll.end();
    expect(scroll.position()).toBe(25);

    scroll.down(100);
    expect(scroll.position()).toBe(25);
    expect(scroll.isFollowing()).toBe(true);
  });
});

describe("panel close semantics", () => {
  it("calls only input.close()", () => {
    const close = vi.fn();
    const focus = vi.fn();
    const input = { close, focus };
    closePanel(input);
    expect(close).toHaveBeenCalledTimes(1);
    expect(focus).not.toHaveBeenCalled();
  });

  it("strips terminal escapes and control characters from rendered lines", () => {
    expect(plain("\u001b[31mred\u001b[0m")).toBe("red");
    expect(plain("tab\there\u0007")).toBe("tab here");
  });
});

describe("panel scroll sync (perf C7)", () => {
  function renderable(): { scrollTo: ReturnType<typeof vi.fn>; height: number } {
    return { scrollTo: vi.fn(), height: 30 };
  }

  /** A handle wired the way the component wires it (sync -> syncScroll). */
  function handleFor(el: ScrollBoxRenderable | null): PanelHandle {
    const handle = createPanelHandle();
    handle.scroll.setViewport(10);
    handle.scroll.setTotal(100);
    handle.renderable = el;
    handle.sync = () => syncScroll(handle, handle.renderable);
    return handle;
  }

  it("does not call scrollTo when the offset is unchanged", () => {
    const el = renderable();
    const handle = handleFor(el as unknown as ScrollBoxRenderable);

    handle.sync();
    expect(el.scrollTo).toHaveBeenCalledTimes(1);
    expect(el.scrollTo).toHaveBeenCalledWith(90);

    // New lines while following the tail keep the offset: re-renders are free.
    handle.scroll.setTotal(100);
    handle.sync();
    handle.sync();
    expect(el.scrollTo).toHaveBeenCalledTimes(1);

    // A moved offset still reaches the host.
    handle.scroll.up();
    handle.sync();
    expect(el.scrollTo).toHaveBeenCalledTimes(2);
    expect(el.scrollTo).toHaveBeenLastCalledWith(89);
  });

  it("positions a freshly mounted renderable even at the same offset", () => {
    const first = renderable();
    const handle = handleFor(first as unknown as ScrollBoxRenderable);
    handle.sync();
    expect(first.scrollTo).toHaveBeenCalledWith(90);

    // The ref callback assigns the element and clears syncedOffset.
    const second = renderable();
    handle.renderable = second as unknown as ScrollBoxRenderable;
    handle.syncedOffset = undefined;
    handle.sync();
    expect(second.scrollTo).toHaveBeenCalledTimes(1);
    expect(second.scrollTo).toHaveBeenCalledWith(90);
  });

  it("keeps the host call when the position moves after a resize", () => {
    const el = renderable();
    const handle = handleFor(el as unknown as ScrollBoxRenderable);
    handle.sync();
    handle.scroll.setViewport(5);
    handle.sync();
    expect(el.scrollTo).toHaveBeenLastCalledWith(95);
  });

  it("is a no-op without a renderable", () => {
    const handle = handleFor(null);
    handle.sync();
    expect(handle.syncedOffset).toBeUndefined();
  });
});
