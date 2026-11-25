import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  VIBE_ACTIVITY_EVENT_NAME,
  VIBE_ACTIVITY_EVENT_TYPES,
  VIBE_ACTIVITY_HANDSHAKE,
  VIBE_ACTIVITY_RPC,
  VIBE_ACTIVITY_RPC_ID,
  VIBE_ACTIVITY_VERSION,
} from "../../src/rpc.js";
import { ActivityPublisher, DEFAULT_COALESCE_MS } from "../../src/activity/publisher.js";
import { ActivityStore } from "../../src/activity/store.js";
import { createFakeRpcDomain } from "../helpers/fake-rpc.js";
import { createManualTimers } from "../helpers/manual-timers.js";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TSC = join(PLUGIN_ROOT, "node_modules", "typescript", "bin", "tsc");
const TYPECHECK_CONFIG = join(
  PLUGIN_ROOT,
  "tests",
  "helpers",
  "rpc-typecheck",
  "tsconfig.json",
);

const CANARY = "sk-testcanary1234567890abcdef";

interface Schema {
  readonly type?: unknown;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: unknown;
  readonly oneOf?: readonly Schema[];
  readonly enum?: readonly unknown[];
  readonly maxLength?: number;
  readonly maxItems?: number;
  readonly items?: Schema;
  readonly anyOf?: readonly Schema[];
}

interface TypedDefinition {
  readonly id: string;
  readonly methods: Readonly<Record<string, { readonly input: Schema; readonly output: Schema }>>;
  readonly events: Readonly<Record<string, { readonly schema: Schema }>>;
}

const definition = VIBE_ACTIVITY_RPC as unknown as TypedDefinition;
const eventSchema = definition.events[VIBE_ACTIVITY_EVENT_NAME]?.schema;
const variants = eventSchema?.oneOf ?? [];

const BASE_PROPERTIES = ["invocationId", "at", "sessionId", "opencodeSessionID", "seq"];
const BASE_REQUIRED = ["invocationId", "at", "opencodeSessionID", "seq", "type"];

function variant(type: string): Schema {
  const found = variants.find((candidate) => {
    const enums = candidate.properties?.["type"]?.enum;
    return enums?.length === 1 && enums[0] === type;
  });
  if (found === undefined) throw new Error(`no schema variant for ${type}`);
  return found;
}

describe("shared RPC definition", () => {
  it("has the locked id, five methods and one activity event", () => {
    expect(definition.id).toBe("opencode-acp-client.vibe-activity");
    expect(VIBE_ACTIVITY_RPC_ID).toBe("opencode-acp-client.vibe-activity");
    expect(Object.keys(definition.methods).sort()).toEqual([
      "getEventsAfter",
      "getLatestState",
      "getSnapshot",
      "handshake",
      "listInvocations",
    ]);
    expect(Object.keys(definition.events)).toEqual([VIBE_ACTIVITY_EVENT_NAME]);
  });

  it("declares every method as a closed object input and output", () => {
    for (const [name, method] of Object.entries(definition.methods)) {
      for (const [side, schema] of [
        ["input", method.input],
        ["output", method.output],
      ] as const) {
        expect(schema.type, `${name}.${side}`).toBe("object");
        expect(schema.additionalProperties, `${name}.${side}`).toBe(false);
        expect(Array.isArray(schema.required), `${name}.${side}`).toBe(true);
      }
    }
    expect(definition.methods["getEventsAfter"]?.input.properties).toHaveProperty("afterSeq");
    expect(definition.methods["getSnapshot"]?.output.properties).toHaveProperty("events");
  });

  it("declares the handshake output the store-backed handler returns", () => {
    expect(VIBE_ACTIVITY_HANDSHAKE).toEqual({
      ok: true,
      plugin: VIBE_ACTIVITY_RPC_ID,
      version: VIBE_ACTIVITY_VERSION,
    });
    const output = definition.methods["handshake"]?.output;
    expect(output?.required).toEqual(["ok", "plugin", "version"]);
  });

  it("keeps the reported version in step with package.json", () => {
    const pkg = JSON.parse(
      readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"),
    ) as { version: string };
    expect(VIBE_ACTIVITY_VERSION).toBe(pkg.version);
  });
});

describe("event schema (wire contract)", () => {
  it("is one object schema over exactly the 25 locked types", () => {
    expect(eventSchema?.type).toBe("object");
    expect(variants).toHaveLength(25);
    const declared = variants
      .map((candidate) => candidate.properties?.["type"]?.enum?.[0])
      .filter((value): value is string => typeof value === "string");
    expect(new Set(declared)).toEqual(new Set(VIBE_ACTIVITY_EVENT_TYPES));
  });

  it("closes every variant and requires the tagged base fields", () => {
    for (const candidate of variants) {
      expect(candidate.type).toBe("object");
      expect(candidate.additionalProperties).toBe(false);
      expect(candidate.required).toEqual(expect.arrayContaining([...BASE_REQUIRED]));
      for (const property of BASE_PROPERTIES) {
        expect(candidate.properties).toHaveProperty(property);
      }
    }
  });

  it("gives reasoning_activity exactly {active}: thought text cannot validate", () => {
    const reasoning = variant("reasoning_activity");
    expect(Object.keys(reasoning.properties ?? {}).sort()).toEqual(
      [...BASE_PROPERTIES, "active", "type"].sort(),
    );
    expect(reasoning.properties?.["delta"]).toBeUndefined();
    expect(reasoning.properties?.["text"]).toBeUndefined();
  });

  it("carries the locked payload caps", () => {
    expect(variant("assistant_chunk").properties?.["delta"]?.maxLength).toBe(4_000);
    expect(variant("assistant_completed").properties?.["text"]?.maxLength).toBe(4_000);
    const diff = variant("tool_updated").properties?.["diff"];
    expect(diff?.properties?.["oldText"]?.anyOf?.[0]?.maxLength).toBe(20_000);
    expect(diff?.properties?.["newText"]?.maxLength).toBe(20_000);
    expect(variant("tool_started").properties?.["title"]?.maxLength).toBe(200);
    expect(variant("warning").properties?.["message"]?.maxLength).toBe(1_000);
    expect(variant("error").properties?.["message"]?.maxLength).toBe(1_000);
    const plan = variant("plan_updated").properties?.["entries"];
    expect(plan?.maxItems).toBe(100);
    expect(plan?.items?.properties?.["content"]?.maxLength).toBe(500);
  });

  it("tags every event with opencodeSessionID and the store-assigned seq", () => {
    const properties = variant("prompt_submitted").properties;
    expect(properties?.["seq"]).toMatchObject({ type: "integer", minimum: 0 });
    expect(properties?.["opencodeSessionID"]).toMatchObject({ type: "string", minLength: 1 });
  });
});

describe("fake registration contract", () => {
  function readInvocationId(input: unknown): string {
    if (typeof input !== "object" || input === null) {
      throw new Error("input must be an object");
    }
    const value = (input as { invocationId?: unknown }).invocationId;
    if (typeof value !== "string") throw new Error("invocationId missing");
    return value;
  }

  function readAfterSeq(input: unknown): number {
    if (typeof input !== "object" || input === null) {
      throw new Error("input must be an object");
    }
    const value = (input as { afterSeq?: unknown }).afterSeq;
    if (typeof value !== "number") throw new Error("afterSeq missing");
    return value;
  }

  /** Reference handlers: exactly the shape w5 wires into ctx.rpc.register. */
  function handlersFor(store: ActivityStore): Record<string, unknown> {
    return {
      listInvocations: async () => ({ invocations: store.listInvocations() }),
      getSnapshot: async (input: unknown) => {
        const snapshot = store.snapshot(readInvocationId(input));
        if (snapshot === null) throw new Error("unknown invocation");
        return { invocation: snapshot.invocation, events: snapshot.events };
      },
      getEventsAfter: async (input: unknown) => ({
        events: store.eventsAfter(readInvocationId(input), readAfterSeq(input)),
      }),
      getLatestState: async () => ({ invocations: store.latestState() }),
      handshake: async () => ({ ...VIBE_ACTIVITY_HANDSHAKE }),
    };
  }

  function seed(store: ActivityStore): void {
    store.begin({ invocationId: "inv_1", opencodeSessionID: "ses_oc_1" });
    store.append("inv_1", {
      invocationId: "inv_1",
      at: 1,
      type: "invocation_started",
    });
    store.append("inv_1", {
      invocationId: "inv_1",
      at: 2,
      type: "assistant_chunk",
      delta: "hello",
    });
    store.append("inv_1", {
      invocationId: "inv_1",
      at: 3,
      type: "tool_started",
      toolCallId: "tc_1",
      title: "Read",
      kind: "read",
      status: "pending",
    });
    store.append("inv_1", {
      invocationId: "inv_1",
      at: 4,
      type: "completed",
      stopReason: "end_turn",
    });
  }

  it("registers the shared definition once with every method handler", async () => {
    const domain = createFakeRpcDomain();
    const store = new ActivityStore();
    const handlers = handlersFor(store);
    const registration = await domain.register(definition, handlers);

    expect(domain.registrations).toBe(1);
    expect(domain.lastDefinition).toBe(definition);
    expect(Object.keys(domain.lastHandlers ?? {}).sort()).toEqual(
      Object.keys(definition.methods).sort(),
    );
    expect(registration.events).toBeTypeOf("object");
    await registration.dispose();
    expect(domain.disposeCount()).toBe(1);
    store.dispose();
  });

  it("serves every method shape from the store", async () => {
    const domain = createFakeRpcDomain();
    const store = new ActivityStore();
    seed(store);
    await domain.register(definition, handlersFor(store));
    const handlers = domain.lastHandlers ?? {};
    const call = async (name: string, input: unknown = {}): Promise<unknown> => {
      const handler = handlers[name];
      if (typeof handler !== "function") throw new Error(`${name} missing`);
      return (handler as (value: unknown) => Promise<unknown>)(input);
    };

    const listed = (await call("listInvocations")) as {
      invocations: Array<Record<string, unknown>>;
    };
    expect(listed.invocations).toHaveLength(1);
    expect(Object.keys(listed.invocations[0] ?? {}).sort()).toEqual([
      "closed",
      "invocationId",
      "lastSeq",
      "opencodeSessionID",
      "startedAt",
      "status",
    ]);
    expect(listed.invocations[0]).toMatchObject({
      invocationId: "inv_1",
      opencodeSessionID: "ses_oc_1",
      status: "completed",
      lastSeq: 4,
      closed: true,
    });

    const snapshot = (await call("getSnapshot", { invocationId: "inv_1" })) as {
      invocation: Record<string, unknown>;
      events: Array<Record<string, unknown>>;
    };
    expect(snapshot.invocation).toMatchObject({ invocationId: "inv_1" });
    expect(snapshot.events.map((event) => event["seq"])).toEqual([1, 2, 3, 4]);

    const after = (await call("getEventsAfter", {
      invocationId: "inv_1",
      afterSeq: 2,
    })) as { events: Array<Record<string, unknown>> };
    expect(after.events.map((event) => event["seq"])).toEqual([3, 4]);

    const latest = (await call("getLatestState")) as {
      invocations: Array<Record<string, unknown>>;
    };
    expect(latest.invocations.map((entry) => entry["invocationId"])).toEqual(["inv_1"]);

    const handshake = (await call("handshake")) as Record<string, unknown>;
    expect(handshake).toEqual({
      ok: true,
      plugin: VIBE_ACTIVITY_RPC_ID,
      version: VIBE_ACTIVITY_VERSION,
    });
    store.dispose();
  });

  it("emits seq-tagged sanitized wire events under the activity name", async () => {
    const domain = createFakeRpcDomain();
    const manual = createManualTimers();
    const store = new ActivityStore({ timers: manual.timers, now: manual.now });
    const registration = await domain.register(definition, handlersFor(store));
    const publisher = new ActivityPublisher({
      emit: (event) => registration.events.emit(VIBE_ACTIVITY_EVENT_NAME, { ...event }),
      timers: manual.timers,
    });

    store.begin({ invocationId: "inv_1", opencodeSessionID: "ses_oc_1" });
    const first = store.append("inv_1", {
      invocationId: "inv_1",
      at: 1,
      type: "assistant_chunk",
      delta: `key ${CANARY}`,
    });
    if (first === null) throw new Error("append returned null");
    publisher.publish(first);
    manual.fireDelay(DEFAULT_COALESCE_MS);

    const second = store.append("inv_1", {
      invocationId: "inv_1",
      at: 2,
      type: "tool_started",
      toolCallId: "tc_1",
      title: "Read",
      kind: "read",
      status: "pending",
    });
    if (second === null) throw new Error("append returned null");
    publisher.publish(second);

    expect(domain.emitted).toHaveLength(2);
    expect(domain.emitted[0]?.name).toBe("activity");
    expect(domain.emitted[0]?.data).toMatchObject({
      invocationId: "inv_1",
      opencodeSessionID: "ses_oc_1",
      seq: 1,
      type: "assistant_chunk",
    });
    expect(String(domain.emitted[0]?.data["delta"])).not.toContain(CANARY);
    expect(JSON.stringify(domain.emitted[0]?.data)).toContain("[redacted]");
    expect(domain.emitted[1]?.data).toMatchObject({ seq: 2, type: "tool_started" });
    store.dispose();
  });

  it("catches an emit rejection and keeps publishing", async () => {
    const domain = createFakeRpcDomain();
    const manual = createManualTimers();
    const store = new ActivityStore({ timers: manual.timers, now: manual.now });
    const registration = await domain.register(definition, handlersFor(store));
    const errors: unknown[] = [];
    const publisher = new ActivityPublisher({
      emit: (event) => registration.events.emit(VIBE_ACTIVITY_EVENT_NAME, { ...event }),
      timers: manual.timers,
      onEmitError: (error) => {
        errors.push(error);
      },
    });

    store.begin({ invocationId: "inv_1", opencodeSessionID: "ses_oc_1" });
    domain.failEmit(new Error("SchemaError: rejected"));

    const rejected = store.append("inv_1", {
      invocationId: "inv_1",
      at: 1,
      type: "prompt_submitted",
    });
    if (rejected === null) throw new Error("append returned null");
    expect(() => publisher.publish(rejected)).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveLength(1);

    domain.failEmit(null);
    const accepted = store.append("inv_1", {
      invocationId: "inv_1",
      at: 2,
      type: "warning",
      message: "still alive",
    });
    if (accepted === null) throw new Error("append returned null");
    publisher.publish(accepted);
    expect(domain.emitted).toHaveLength(1);
    expect(domain.emitted[0]?.data).toMatchObject({ type: "warning" });
    store.dispose();
  });
});

describe("emitted module", () => {
  it("dist/rpc.js carries zero runtime SDK imports", () => {
    const emitted = join(PLUGIN_ROOT, "dist", "rpc.js");
    expect(
      existsSync(emitted),
      "dist/rpc.js missing: run `npm run build` before the test suite",
    ).toBe(true);
    const source = readFileSync(emitted, "utf8");
    expect(source).toContain(VIBE_ACTIVITY_RPC_ID);
    // No runtime import of any SDK, the facade or anything else: the TUI entry
    // imports this module without dragging the root plugin runtime in.
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bfrom\s*["']/);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  it("typechecks the shared literal on both entry shapes (server + TUI client)", async () => {
    expect(existsSync(TYPECHECK_CONFIG)).toBe(true);
    const result = await runTsc(TYPECHECK_CONFIG);
    expect(result.code, result.output).toBe(0);
  });
});

function runTsc(project: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TSC, "-p", project], {
      cwd: PLUGIN_ROOT,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const collect = (chunk: Buffer): void => {
      if (output.length < 20_000) output += chunk.toString("utf8");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      resolve({ code: 1, output: String(error) });
    });
    child.on("close", (code) => {
      resolve({ code, output });
    });
  });
}
