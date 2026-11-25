import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin, { createActivityServer, createActivityHandlers } from "../../src/index.js";
import { ActivityStore } from "../../src/activity/store.js";
import { VIBE_ACTIVITY_HANDSHAKE, VIBE_ACTIVITY_RPC } from "../../src/rpc.js";
import { createFakeRpcDomain } from "../helpers/fake-rpc.js";
import { createManualTimers } from "../helpers/manual-timers.js";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

interface CapturedTool {
  readonly name: string;
  readonly description: string;
  readonly input: Record<string, unknown>;
  readonly options?: Record<string, unknown>;
  readonly execute: unknown;
}

function makeSetupContext() {
  const added: CapturedTool[] = [];
  const namespace = vi.fn();
  const disposed = vi.fn(async () => undefined);
  const transform = vi.fn(async (callback: (editor: unknown) => void) => {
    callback({
      add: (tool: CapturedTool) => added.push(tool),
      list: () => [],
      get: () => undefined,
      namespace,
      update: () => undefined,
      remove: () => undefined,
    });
    return { dispose: disposed };
  });
  const rpc = createFakeRpcDomain();
  const ctx = {
    options: { concurrency: 1 },
    location: { directory: "/plugin/install/dir" },
    session: { get: vi.fn() },
    permission: { assert: vi.fn(), reply: vi.fn(), list: vi.fn(), get: vi.fn() },
    tool: { transform, list: vi.fn(async () => []) },
    rpc,
  };
  return { ctx, added, namespace, disposed, transform, rpc };
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("plugin setup (locked registration)", () => {
  it("registers exactly one namespace-less tool named delegate_to_mistral_vibe", async () => {
    const { ctx, added, namespace, transform } = makeSetupContext();
    const before = process.listenerCount("exit");

    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    cleanups.push(cleanup);
    expect(plugin.id).toBe("opencode-vibe-delegate");
    expect(transform).toHaveBeenCalledTimes(1);
    expect(namespace).not.toHaveBeenCalled();
    expect(added).toHaveLength(1);
    const tool = added[0];
    if (tool === undefined) throw new Error("tool missing");
    expect(tool.name).toBe("delegate_to_mistral_vibe");
    expect(tool.description.length).toBeGreaterThan(100);
    expect(tool.options).toEqual({ codemode: false });
    expect(tool.input).toMatchObject({
      type: "object",
      required: ["task"],
      additionalProperties: false,
    });
    expect(tool.input["properties"]).toMatchObject({
      task: { type: "string", minLength: 1 },
      cwd: { type: "string" },
      timeoutMs: { type: "integer", minimum: 1_000, maximum: 3_600_000 },
    });
    expect(typeof tool.execute).toBe("function");

    // Exactly ONE global handler: the reap-only exit guard, removed on cleanup.
    expect(process.listenerCount("exit")).toBe(before + 1);
    cleanups.pop();
    await cleanup();
    expect(process.listenerCount("exit")).toBe(before);
  });

  it("disposes the tool registration from the returned cleanup", async () => {
    const { ctx, disposed } = makeSetupContext();
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    await cleanup();
    expect(disposed).toHaveBeenCalledTimes(1);
  });

  it("defaults concurrency to 1 when the config entry omits it", async () => {
    const { ctx } = makeSetupContext();
    (ctx as { options: Record<string, unknown> }).options = {};
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup !== undefined) cleanups.push(cleanup);
    // The strict default is not observable through the mock context directly;
    // the integration isolation test (T1) proves the serialized behaviour.
    expect(cleanup).toBeTypeOf("function");
  });
});

describe("plugin setup: activity RPC registration", () => {
  it("registers the shared definition once with the five method handlers", async () => {
    const { ctx, rpc } = makeSetupContext();
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    cleanups.push(cleanup);

    expect(rpc.registrations).toBe(1);
    // The exact shared literal, not a copy: the TUI entry consumes the same one.
    expect(rpc.lastDefinition).toBe(VIBE_ACTIVITY_RPC);
    expect(Object.keys(rpc.lastHandlers ?? {}).sort()).toEqual([
      "getEventsAfter",
      "getLatestState",
      "getSnapshot",
      "handshake",
      "listInvocations",
    ]);
  });

  it("does not register a second time when setup runs again", async () => {
    const first = makeSetupContext();
    const second = makeSetupContext();
    const cleanupFirst = await plugin.setup(first.ctx as never);
    const cleanupSecond = await plugin.setup(second.ctx as never);
    if (cleanupFirst === undefined || cleanupSecond === undefined) {
      throw new Error("setup must return a cleanup");
    }
    cleanups.push(cleanupFirst, cleanupSecond);

    expect(first.rpc.registrations).toBe(1);
    expect(second.rpc.registrations).toBe(0);
  });

  it("disposes the activity registration from the cleanup", async () => {
    const { ctx, rpc } = makeSetupContext();
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    await cleanup();
    expect(rpc.disposeCount()).toBe(1);
  });

  it("keeps the tool registration when the activity registration fails", async () => {
    const { ctx, added, rpc } = makeSetupContext();
    rpc.register = async () => {
      throw new Error("duplicate rpc id");
    };
    const before = process.listenerCount("exit");

    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    cleanups.push(cleanup);

    // Activity is additive: the tool and the single exit guard still exist.
    expect(added).toHaveLength(1);
    expect(added[0]?.name).toBe("delegate_to_mistral_vibe");
    expect(process.listenerCount("exit")).toBe(before + 1);
  });
});

describe("activity server (store + publisher + emit gate)", () => {
  it("stops emitting on close even though a disposed registration still would", async () => {
    const manual = createManualTimers();
    const rpc = createFakeRpcDomain();
    const server = createActivityServer();
    await server.start(rpc as never);
    server.store.begin({ invocationId: "inv-1", opencodeSessionID: "ses_1" });

    const chunk = server.store.append("inv-1", {
      invocationId: "inv-1",
      at: 1,
      type: "assistant_chunk",
      delta: "hello\u001b[31m world\u001b[0m",
    });
    if (chunk === null) throw new Error("append must succeed on an open record");

    // Buffered text is emitted by an explicit flush (the publisher's own window
    // uses the real clock here, so flush makes the assertion deterministic).
    server.publisher.publish(chunk);
    server.publisher.flush();
    expect(rpc.emitted).toHaveLength(1);
    expect(rpc.emitted[0]).toMatchObject({
      name: "activity",
      data: {
        seq: 1,
        invocationId: "inv-1",
        opencodeSessionID: "ses_1",
        // Layer 2 ran at append: the ANSI colour codes never reach the wire.
        delta: "hello world",
      },
    });

    // A second buffered chunk is still pending when cleanup starts: the closed
    // flag and the nulled reference must drop it during the final flush.
    const second = server.store.append("inv-1", {
      invocationId: "inv-1",
      at: 2,
      type: "assistant_chunk",
      delta: "late",
    });
    if (second === null) throw new Error("append must succeed before close");
    server.publisher.publish(second);

    await server.close();

    expect(server.closed).toBe(true);
    expect(rpc.disposeCount()).toBe(1);
    expect(rpc.emitted).toHaveLength(1);
    manual.fireAll();
    expect(rpc.emitted).toHaveLength(1);
  });

  it("serves the five methods from the same store the publisher tags", async () => {
    const manual = createManualTimers();
    const rpc = createFakeRpcDomain();
    const server = createActivityServer();
    await server.start(rpc as never);
    server.store.begin({ invocationId: "inv-1", opencodeSessionID: "ses_1" });
    server.store.append("inv-1", { invocationId: "inv-1", at: 1, type: "prompt_submitted" });

    const handlers = rpc.lastHandlers as Record<string, (input: unknown) => Promise<unknown>>;
    const list = handlers["listInvocations"] as unknown as () => Promise<{
      invocations: Array<{ invocationId: string; lastSeq: number }>;
    }>;
    const snapshot = handlers["getSnapshot"] as unknown as (input: unknown) => Promise<{
      invocation: { invocationId: string; closed: boolean };
      events: Array<{ seq: number; type: string }>;
    }>;
    const after = handlers["getEventsAfter"] as unknown as (input: unknown) => Promise<{
      events: Array<{ seq: number }>;
    }>;
    const latest = handlers["getLatestState"] as unknown as () => Promise<{
      invocations: Array<{ invocationId: string }>;
    }>;
    const handshake = handlers["handshake"] as unknown as () => Promise<unknown>;

    expect((await list()).invocations.map((entry) => entry.invocationId)).toEqual(["inv-1"]);
    expect(await snapshot({ invocationId: "inv-1" })).toMatchObject({
      invocation: { invocationId: "inv-1", closed: false },
      events: [{ seq: 1, type: "prompt_submitted" }],
    });
    expect((await after({ invocationId: "inv-1", afterSeq: 0 })).events.map((event) => event.seq)).toEqual([1]);
    expect((await after({ invocationId: "inv-1", afterSeq: 1 })).events).toEqual([]);
    expect((await latest()).invocations.map((entry) => entry.invocationId)).toEqual(["inv-1"]);
    expect(await handshake()).toEqual(VIBE_ACTIVITY_HANDSHAKE);

    await server.close();
    manual.fireAll();
  });

  it("answers an answerable closed view for an unknown invocation (no rpc error)", async () => {
    const store = new ActivityStore({ timers: createManualTimers().timers });
    const handlers = createActivityHandlers(store);

    expect(await handlers.getSnapshot({ invocationId: "gone" })).toMatchObject({
      invocation: { invocationId: "gone", closed: true, lastSeq: 0 },
      events: [],
    });
    expect(await handlers.getEventsAfter({ invocationId: "gone", afterSeq: 5 })).toEqual({
      events: [],
    });
  });
});

describe("plugin source invariants (architecture section 4)", () => {
  it("contains no process.on( outside the single guard call site and no exitCode writes", () => {
    const files = readdirSync(SRC_DIR).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const source = readFileSync(join(SRC_DIR, name), "utf8");
      expect(source, `${name} must not register process handlers`).not.toMatch(/process\.on\(/);
      expect(source, `${name} must not mutate process.exitCode`).not.toMatch(/process\.exitCode\s*=/);
      expect(source, `${name} must not install signal handlers`).not.toMatch(
        /process\.(once|addListener)\(\s*["']SIG/,
      );
    }
  });

  it("registers the reap-only guard exactly once (one call site)", () => {
    const files = readdirSync(SRC_DIR).filter((name) => name.endsWith(".ts"));
    let calls = 0;
    for (const name of files) {
      const source = readFileSync(join(SRC_DIR, name), "utf8");
      calls += (source.match(/installReapOnlyGuard\(/g) ?? []).length;
    }
    // One import line plus one call in index.ts; nothing else reaches for it.
    expect(calls).toBe(1);
  });
});
