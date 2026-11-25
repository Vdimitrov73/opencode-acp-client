import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../../src/index.js";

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
  const ctx = {
    options: { concurrency: 1 },
    location: { directory: "/plugin/install/dir" },
    session: { get: vi.fn() },
    permission: { assert: vi.fn(), reply: vi.fn(), list: vi.fn(), get: vi.fn() },
    tool: { transform, list: vi.fn(async () => []) },
  };
  return { ctx, added, namespace, disposed, transform };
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
