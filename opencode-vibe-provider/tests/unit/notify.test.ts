import { describe, expect, it, vi } from "vitest";
import { Notifier, ProviderLog } from "../../src/notify.js";
import { createProviderRpcHandlers } from "../../src/rpc.js";

describe("Notifier", () => {
  it("dedupes by level+message, keeps a bounded replay log, and feeds the sink", () => {
    const lines: string[] = [];
    const notifier = new Notifier({ write: (line: string) => lines.push(line) } as unknown as ProviderLog);
    const sink = vi.fn();
    notifier.setSink(sink);

    notifier.warn("careful");
    notifier.warn("careful");
    notifier.error("careful");
    notifier.warn("other");

    expect(lines).toEqual(["careful", "careful", "other"]);
    expect(sink).toHaveBeenCalledTimes(3);
    expect(notifier.listNotices()).toEqual([
      { level: "warning", message: "careful" },
      { level: "error", message: "careful" },
      { level: "warning", message: "other" },
    ]);
  });

  it("never throws when the log or sink throws", () => {
    const notifier = new Notifier({
      write: () => {
        throw new Error("disk gone");
      },
    } as unknown as ProviderLog);
    notifier.setSink(() => {
      throw new Error("surface gone");
    });
    expect(() => notifier.warn("still fine")).not.toThrow();
  });
});

describe("provider RPC handlers", () => {
  it("replays notices and answers cost per session", async () => {
    const notifier = new Notifier({ write: () => undefined } as unknown as ProviderLog);
    notifier.warn("first");
    const handlers = createProviderRpcHandlers({
      notifier,
      costFor: (sessionID) => (sessionID === "ses-1" ? 1.5 : undefined),
      turns: () => [],
    });
    await expect(handlers.pending()).resolves.toEqual({
      notices: [{ level: "warning", message: "first" }],
    });
    await expect(handlers.cost({ sessionID: "ses-1" })).resolves.toEqual({
      sessionID: "ses-1",
      usd: 1.5,
    });
    await expect(handlers.cost({ sessionID: "ses-2" })).resolves.toEqual({
      sessionID: "ses-2",
      usd: null,
    });
    await expect(handlers.cost({ nope: 1 })).resolves.toEqual({ sessionID: "", usd: null });
  });

  it("returns the bounded trace ring and caps oversized provider input", async () => {
    const notifier = new Notifier({ write: () => undefined } as unknown as ProviderLog);
    const record = (seq: number) => ({
      v: 1 as const,
      seq,
      reason: "reused" as const,
      outcome: "ok" as const,
      durationBucket: "under_100ms" as const,
    });
    const handlers = createProviderRpcHandlers({
      notifier,
      costFor: () => undefined,
      turns: () => Array.from({ length: 60 }, (_, index) => record(index + 1)),
    });
    const result = await handlers.turns();
    expect(result.turns).toHaveLength(50);
    expect(result.turns[0]?.seq).toBe(11);
    expect(result.turns.at(-1)?.seq).toBe(60);
  });
});
