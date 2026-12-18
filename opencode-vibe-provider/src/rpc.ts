/**
 * Provider RPC surface (Phase 1, R18): `rpc.opencode-vibe-provider.*` for
 * diagnostics surfaces - a `pending` replay of recent notices, a `cost`
 * lookup per OpenCode session, and `notice`/`cost` events as they happen.
 * Registration failure costs the channel only, never activation (the
 * notifier degrades to stderr + log file). Mirrors the delegate plugin's
 * activity RPC shapes (plain JSON schemas, narrowed handler inputs).
 */

import type { Notifier } from "./notify.js";
import {
  TURN_DURATION_BUCKETS,
  TURN_OUTCOMES,
  TURN_REASONS,
  TURN_RING_LIMIT,
  type TurnTraceRecord,
} from "./turn-trace.js";

export const PROVIDER_RPC_ID = "opencode-vibe-provider";

const EMPTY_INPUT = {
  type: "object",
  required: [],
  additionalProperties: false,
} as const;

const SESSION_INPUT = {
  type: "object",
  properties: {
    sessionID: { type: "string", minLength: 1, maxLength: 256 },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const;

const NOTICE_SCHEMA = {
  type: "object",
  properties: {
    level: { type: "string", enum: ["info", "warning", "error"] },
    message: { type: "string", maxLength: 2000 },
  },
  required: ["level", "message"],
  additionalProperties: false,
} as const;

const COST_SCHEMA = {
  type: "object",
  properties: {
    sessionID: { type: "string", maxLength: 256 },
    usd: { type: ["number", "null"] },
  },
  required: ["sessionID", "usd"],
  additionalProperties: false,
} as const;

const PENDING_OUTPUT = {
  type: "object",
  properties: {
    notices: { type: "array", maxItems: 50, items: NOTICE_SCHEMA },
  },
  required: ["notices"],
  additionalProperties: false,
} as const;

const TURN_SCHEMA = {
  type: "object",
  properties: {
    v: { type: "integer", enum: [1] },
    seq: { type: "integer", minimum: 0, maximum: 1_000_000_000 },
    reason: { type: "string", enum: TURN_REASONS },
    outcome: { type: "string", enum: TURN_OUTCOMES },
    durationBucket: { type: "string", enum: TURN_DURATION_BUCKETS },
  },
  required: ["v", "seq", "reason", "outcome", "durationBucket"],
  additionalProperties: false,
} as const;

const TURNS_OUTPUT = {
  type: "object",
  properties: {
    turns: { type: "array", maxItems: TURN_RING_LIMIT, items: TURN_SCHEMA },
  },
  required: ["turns"],
  additionalProperties: false,
} as const;

export const PROVIDER_RPC = {
  id: PROVIDER_RPC_ID,
  methods: {
    pending: { input: EMPTY_INPUT, output: PENDING_OUTPUT },
    cost: { input: SESSION_INPUT, output: COST_SCHEMA },
    turns: { input: EMPTY_INPUT, output: TURNS_OUTPUT },
  },
  events: {
    notice: { schema: NOTICE_SCHEMA },
    cost: { schema: COST_SCHEMA },
    turn: { schema: TURN_SCHEMA },
  },
} as const;

export interface ProviderRpcHandlersDeps {
  readonly notifier: Notifier;
  readonly costFor: (sessionID: string) => number | undefined;
  readonly turns: () => readonly TurnTraceRecord[];
}

function readSessionID(input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const value = (input as Record<string, unknown>)["sessionID"];
  return typeof value === "string" && value.length <= 256 ? value : "";
}

export function createProviderRpcHandlers(deps: ProviderRpcHandlersDeps) {
  return {
    async pending(): Promise<{ notices: Array<{ level: string; message: string }> }> {
      return {
        notices: deps.notifier
          .listNotices()
          .map((entry) => ({ level: entry.level, message: entry.message.slice(0, 2000) })),
      };
    },
    async cost(input: unknown): Promise<{ sessionID: string; usd: number | null }> {
      const sessionID = readSessionID(input);
      return { sessionID, usd: deps.costFor(sessionID) ?? null };
    },
    async turns(): Promise<{ turns: TurnTraceRecord[] }> {
      return {
        turns: deps
          .turns()
          .slice(-TURN_RING_LIMIT)
          .map((record) => ({ ...record })),
      };
    },
  };
}
