/**
 * opencode-vibe-delegate: OpenCode v2.4.1 server plugin that exposes Mistral
 * Vibe (the official `vibe-acp` harness, ACP v1) as the tool
 * `delegate_to_mistral_vibe`.
 *
 * Contracts: docs/plan/20261124-opencode-vibe-plugin/architecture.md sections
 * 1-2 (loading, locked registration) and 4-5 (execute shape, cwd resolution);
 * docs/plan/20261125-vibe-live-activity/architecture.md rev 2 sections 3/7.5/9.3
 * (activity store, RPC registration, cleanup order).
 * The core is consumed only through the facade `opencode-acp-client/vibe`; no
 * ACP logic, model routing or credential handling lives here.
 *
 * Global process handlers: exactly ONE, registered here at setup and removed in
 * the returned cleanup -- `installReapOnlyGuard`, which adds an `exit` listener
 * that SIGKILLs live child trees. No signal handlers, no exit-code mutation.
 */

import { Plugin } from "@opencode/plugin";
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin";
import { installReapOnlyGuard } from "opencode-acp-client/vibe";
import { ActivityPublisher } from "./activity/publisher.js";
import { ActivityStore, type InvocationSummary, type WireActivityEvent } from "./activity/store.js";
import { createExecute } from "./execute.js";
import {
  VIBE_ACTIVITY_HANDSHAKE,
  VIBE_ACTIVITY_RPC,
  VIBE_ACTIVITY_EVENT_NAME,
} from "./rpc.js";
import { createSemaphore } from "./semaphore.js";

/** Effective tool id: namespace-less `editor.add({ name })` (proven live). */
const TOOL_NAME = "delegate_to_mistral_vibe";
const PLUGIN_ID = "opencode-vibe-delegate";
/** Strictest safe default when the config entry omits `options.concurrency`. */
const DEFAULT_CONCURRENCY = 1;
/** Reported for an unknown or already-swept invocation summary. */
const UNKNOWN_SESSION_ID = "unknown";

/**
 * A ProcessManager owned by one in-flight invocation. The facade deliberately
 * does not export the constructor (one manager per invocation is created by
 * `createVibeAgent`), so the type is taken from the guard's own parameter.
 */
type AgentProcessManager = Parameters<typeof installReapOnlyGuard>[0];

/** The RPC surface of the plugin context (only `register` is used here). */
type PluginRpcDomain = PluginContext["rpc"];

/**
 * The registration as this module uses it. `ReturnType` on the generic
 * `register` collapses the definition to its constraint, whose `events.emit`
 * accepts any event name; naming the activity event keeps the call site exact.
 */
interface ActivityRegistration {
  readonly events: {
    emit(
      name: typeof VIBE_ACTIVITY_EVENT_NAME,
      data: Readonly<Record<string, unknown>>,
    ): Promise<void>;
  };
  dispose(): Promise<void>;
}

const TOOL_DESCRIPTION =
  "Delegate a task to Mistral Vibe, an independent external coding agent that " +
  "runs through the official vibe-acp executable over ACP v1 (its own " +
  "subprocess and its own ACP session per call). Vibe has its own model, " +
  "configuration, skills, agents and MCP servers, and it does not share this " +
  "model's reasoning or context, so send a complete, self-contained task. It " +
  "operates in the session project directory (or in the optional cwd when that " +
  "stays inside the workspace) and can inspect and modify project files with " +
  "its own tools and run terminal commands, subject to its own permission " +
  "system: every request it makes is surfaced for approval and can only be " +
  "granted one time. Vibe performs the actual work and returns its findings or " +
  "implementation to OpenCode; use it when the task needs real code changes or " +
  "terminal work rather than advice. The optional model input names a Vibe " +
  "model alias to select for this call (validated against the aliases " +
  "vibe-acp advertises for the session); omit it to use Vibe's configured " +
  "default model.";

/**
 * Exit-only reap over every manager owned by an in-flight invocation. The guard
 * calls one method, `killAllSync()`, from its single exit listener
 * (src/process/manager.ts installExitGuards), so this adapter is a faithful
 * stand-in for the facade's ProcessManager type.
 */
function createReapTarget(live: Set<AgentProcessManager>): AgentProcessManager {
  return {
    killAllSync: (): number => {
      let killed = 0;
      for (const manager of live) killed += manager.killAllSync();
      return killed;
    },
  } as unknown as AgentProcessManager;
}

/**
 * Server-side activity hub: the process-wide store, the throttled publisher and
 * the single RPC registration that serves them. The store lives in this
 * long-running process, which is why clients recover via snapshot/replay
 * (research/rpc.md (c)); nothing here writes to disk.
 */
export interface ActivityServer {
  readonly store: ActivityStore;
  readonly publisher: ActivityPublisher;
  /** True once cleanup has started; no further event may be emitted. */
  readonly closed: boolean;
  /** Registers the RPC domain exactly once (idempotent across setups). */
  start(rpc: PluginRpcDomain): Promise<void>;
  /** Closed flag, nulled reference, then dispose (research/rpc.md (e)). */
  close(): Promise<void>;
}

export function createActivityServer(): ActivityServer {
  const store = new ActivityStore();
  let registration: ActivityRegistration | null = null;
  let closedFlag = false;

  const publisher = new ActivityPublisher({
    // The publisher already catches synchronous throws and rejections; the
    // closed flag and the nulled reference are what stop delivery after unload.
    emit: (event: WireActivityEvent): Promise<void> | void => {
      if (closedFlag) return;
      const current = registration;
      // Before registration completes, early events are still in the store, so
      // the client's mandatory snapshot/replay covers them.
      if (current === null) return;
      return current.events.emit(VIBE_ACTIVITY_EVENT_NAME, event);
    },
  });

  return {
    store,
    publisher,

    get closed(): boolean {
      return closedFlag;
    },

    async start(rpc: PluginRpcDomain): Promise<void> {
      if (closedFlag || registration !== null) return;
      registration = await rpc.register(
        VIBE_ACTIVITY_RPC,
        createActivityHandlers(store),
      );
    },

    async close(): Promise<void> {
      if (closedFlag) return;
      // A disposed registration still broadcasts on `events.emit`, so the flag
      // and the reference go first; disposal alone would not stop delivery.
      closedFlag = true;
      const current = registration;
      registration = null;
      publisher.dispose();
      store.dispose();
      await current?.dispose();
    },
  };
}

/**
 * The five method handlers, backed by one store. Plain JSON-Schema methods infer
 * `unknown` payloads, so each handler narrows its own input (the host has
 * already validated it); outputs are plain JSON objects the host re-validates.
 */
export function createActivityHandlers(store: ActivityStore) {
  return {
    async listInvocations(): Promise<{ invocations: InvocationSummary[] }> {
      return { invocations: [...store.listInvocations()] };
    },

    async getSnapshot(input: unknown): Promise<{
      invocation: InvocationSummary;
      events: WireActivityEvent[];
    }> {
      const invocationId = readInvocationId(input);
      const snapshot = store.snapshot(invocationId);
      // A record can be swept between listInvocations and getSnapshot; the
      // schema has no null variant, so answer with an empty closed view instead
      // of an RPC error.
      return snapshot === null
        ? { invocation: unknownSummary(invocationId), events: [] }
        : { invocation: snapshot.invocation, events: [...snapshot.events] };
    },

    async getEventsAfter(input: unknown): Promise<{ events: WireActivityEvent[] }> {
      const { invocationId, afterSeq } = readEventsAfterInput(input);
      return { events: [...store.eventsAfter(invocationId, afterSeq)] };
    },

    async getLatestState(): Promise<{ invocations: InvocationSummary[] }> {
      return { invocations: [...store.latestState()] };
    },

    async handshake(): Promise<typeof VIBE_ACTIVITY_HANDSHAKE> {
      return VIBE_ACTIVITY_HANDSHAKE;
    },
  };
}

function readInvocationId(input: unknown): string {
  if (typeof input === "object" && input !== null) {
    const value = (input as Record<string, unknown>)["invocationId"];
    if (typeof value === "string" && value.length > 0) return value;
  }
  // Unreachable after host input validation; fail closed rather than guess.
  throw new TypeError("activity method requires an invocationId");
}

function readEventsAfterInput(input: unknown): {
  invocationId: string;
  afterSeq: number;
} {
  const invocationId = readInvocationId(input);
  const value = (input as Record<string, unknown>)["afterSeq"];
  const afterSeq =
    typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
  return { invocationId, afterSeq };
}

function unknownSummary(invocationId: string): InvocationSummary {
  return {
    invocationId,
    opencodeSessionID: UNKNOWN_SESSION_ID,
    status: "exited",
    startedAt: 0,
    lastSeq: 0,
    closed: true,
  };
}

/**
 * One activity server per process. A second setup while the first is live reuses
 * it, so the RPC definition is registered once; after cleanup (or a host
 * reload) the closed server is replaced by a fresh one.
 */
let activityServer: ActivityServer | null = null;

function activityServerFor(): ActivityServer {
  const current = activityServer;
  if (current !== null && !current.closed) return current;
  const created = createActivityServer();
  activityServer = created;
  return created;
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const liveManagers = new Set<AgentProcessManager>();
    // Registered ONCE, before any tool call can exist; removed in the cleanup.
    const detachGuard = installReapOnlyGuard(createReapTarget(liveManagers));
    // `ctx.options` is the config entry's `options` object, verbatim.
    const semaphore = createSemaphore(
      Number(ctx.options?.concurrency ?? DEFAULT_CONCURRENCY),
    );
    // RPC registration is idempotent: the handlers and the publisher share this
    // process-wide store, so a double setup cannot fork the state. Activity
    // publishing is ADDITIVE: a host without the RPC domain, or a rejected
    // registration, must never cost the tool registration.
    const activity = activityServerFor();
    try {
      await activity.start(ctx.rpc);
    } catch {
      // The store/publisher stay memory-only and unemitted; the tool is intact.
    }
    const execute = createExecute({
      ctx,
      semaphore,
      trackProcessManager: (manager) => {
        liveManagers.add(manager);
        return () => {
          liveManagers.delete(manager);
        };
      },
      activity: { store: activity.store, publisher: activity.publisher },
    });

    const registration = await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              minLength: 1,
              description:
                "Complete task description for Mistral Vibe; it does not see this conversation.",
            },
            cwd: {
              type: "string",
              description:
                "Optional working directory; must resolve inside the session workspace.",
            },
            timeoutMs: {
              type: "integer",
              minimum: 1_000,
              maximum: 3_600_000,
              description: "Optional max execution duration ms.",
            },
            model: {
              type: "string",
              minLength: 1,
              maxLength: 200,
              description:
                "Optional Vibe model alias to select for this call, as " +
                "advertised by vibe-acp for the session. Omit to use " +
                "Vibe's configured default model. An unknown alias fails " +
                "before any prompt is sent.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute,
      });
    });

    return async () => {
      // Activity first: the closed flag and the nulled registration stop
      // delivery before the handlers disappear. Then the tool registration
      // (idempotent disposal), and the guard removal last so an in-flight
      // invocation keeps its exit reap until the plugin is unloaded.
      await activity.close();
      await registration.dispose();
      detachGuard();
    };
  },
});
