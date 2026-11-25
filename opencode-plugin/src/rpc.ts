/**
 * The shared, portable RPC contract for live Vibe activity (plan
 * 20261125-vibe-live-activity, architecture.md rev 2 section 7).
 *
 * This module is imported by BOTH plugin entries: the server entry passes the
 * definition to `ctx.rpc.register`, the TUI entry passes it to
 * `ctx.client.rpc(...)`. It therefore contains only plain JSON-Schema data and
 * a TYPE-ONLY SDK import, so the emitted `dist/rpc.js` has zero runtime
 * imports (proven by tests/unit/rpc.test.ts) and the TUI entry never pulls the
 * root `@opencode/plugin` runtime in through it.
 *
 * Locked decisions carried here:
 * - id "opencode-acp-client.vibe-activity"; one event "activity";
 * - plain JSON schemas infer `unknown` in both entries, so consumers narrow
 *   locally and the HOST validates input/output/emit at runtime;
 * - every variant is `additionalProperties: false`; `reasoning_activity` has
 *   exactly `{ active }`, which makes thought-text exclusion schema-enforceable;
 * - caps: text/delta 4000, diff oldText+newText 20000, title 200, message 1000,
 *   plan 100 entries x 500 chars (enforced again at layer 2 in activity/).
 */

import type { Rpc } from "@opencode/plugin";

/** Definition id; also the TUI slot/panel name and the event namespace. */
export const VIBE_ACTIVITY_RPC_ID = "opencode-acp-client.vibe-activity";
/** The single registered event name; the bus type is `rpc.<id>.activity`. */
export const VIBE_ACTIVITY_EVENT_NAME = "activity";
/** Reported by the `handshake` method; kept in step with package.json. */
export const VIBE_ACTIVITY_VERSION = "0.1.0";

const MAX_TEXT = 4_000;
const MAX_DIFF = 20_000;
const MAX_TITLE = 200;
const MAX_MESSAGE = 1_000;
const MAX_PATH = 1_000;
const MAX_PLAN_ENTRIES = 100;
const MAX_PLAN_ENTRY_CHARS = 500;
const MAX_IDENTIFIER = 128;
const MAX_SESSION_ID = 256;

/** The 25 locked activity types (architecture.md rev 2 section 5). */
export const VIBE_ACTIVITY_EVENT_TYPES = [
  "invocation_started",
  "process_started",
  "acp_initialized",
  "session_created",
  "prompt_submitted",
  "completed",
  "cancelled",
  "failed",
  "process_exited",
  "assistant_chunk",
  "assistant_completed",
  "reasoning_activity",
  "plan_updated",
  "tool_started",
  "tool_updated",
  "tool_completed",
  "tool_failed",
  "permission_requested",
  "permission_approved",
  "permission_rejected",
  "permission_timed_out",
  "usage_updated",
  "retrying",
  "warning",
  "error",
] as const;

const STRING: { readonly type: "string" } = { type: "string" };
const NULLABLE_STRING = { anyOf: [STRING, { type: "null" }] } as const;

/** Base properties of every wire event (section 5). */
const BASE_PROPERTIES = {
  invocationId: { type: "string", minLength: 1, maxLength: MAX_IDENTIFIER },
  at: { type: "number", minimum: 0 },
  sessionId: { type: "string", maxLength: MAX_SESSION_ID },
  opencodeSessionID: { type: "string", minLength: 1, maxLength: MAX_IDENTIFIER },
  seq: { type: "integer", minimum: 0 },
} as const;

const BASE_REQUIRED = [
  "invocationId",
  "at",
  "opencodeSessionID",
  "seq",
  "type",
] as const;

const ENTRY_STATUS = [
  "pending",
  "in_progress",
  "completed",
] as const;
const ENTRY_PRIORITY = ["low", "medium", "high"] as const;
const TOOL_STATUS = [
  "pending",
  "in_progress",
  "completed",
  "failed",
] as const;

const PLAN_ENTRY = {
  type: "object",
  properties: {
    content: { type: "string", maxLength: MAX_PLAN_ENTRY_CHARS },
    status: { type: "string", enum: ENTRY_STATUS },
    priority: { type: "string", enum: ENTRY_PRIORITY },
  },
  required: ["content", "status", "priority"],
  additionalProperties: false,
} as const;

const TOOL_DIFF = {
  type: "object",
  properties: {
    path: { type: "string", maxLength: MAX_PATH },
    oldText: {
      anyOf: [{ type: "string", maxLength: MAX_DIFF }, { type: "null" }],
    },
    newText: { type: "string", maxLength: MAX_DIFF },
    added: { type: "integer", minimum: 0 },
    removed: { type: "integer", minimum: 0 },
  },
  required: ["path", "oldText", "newText", "added", "removed"],
  additionalProperties: false,
} as const;

const COST = {
  type: "object",
  properties: {
    amount: { type: "number" },
    currency: { type: "string", maxLength: MAX_TITLE },
  },
  required: ["amount", "currency"],
  additionalProperties: false,
} as const;

const PERMISSION_PROPERTIES = {
  requestId: { type: "string", maxLength: MAX_TITLE },
  toolCallId: { type: "string", maxLength: MAX_TITLE },
  title: { type: "string", maxLength: MAX_TITLE },
  kind: { type: "string", maxLength: MAX_TITLE },
} as const;

const PERMISSION_REQUIRED = [
  "requestId",
  "toolCallId",
  "title",
  "kind",
] as const;

/**
 * One complete object schema per event type. Every variant repeats the base
 * properties and sets `additionalProperties: false`, so a payload carrying an
 * undeclared field (for example thought text on `reasoning_activity`) can never
 * validate.
 */
const EVENT_VARIANTS = [
  {
    type: "object",
    properties: { ...BASE_PROPERTIES, type: { type: "string", enum: ["invocation_started"] } },
    required: BASE_REQUIRED,
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["process_started"] },
      pid: { type: "integer", minimum: 1 },
    },
    required: [...BASE_REQUIRED, "pid"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["acp_initialized"] },
      protocolVersion: { type: "integer", minimum: 1 },
      agentName: { type: "string", maxLength: MAX_TITLE },
      agentVersion: { type: "string", maxLength: MAX_TITLE },
    },
    required: [...BASE_REQUIRED, "protocolVersion", "agentName", "agentVersion"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["session_created"] },
      cwd: { type: "string", maxLength: MAX_PATH },
    },
    required: [...BASE_REQUIRED, "sessionId", "cwd"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: { ...BASE_PROPERTIES, type: { type: "string", enum: ["prompt_submitted"] } },
    required: BASE_REQUIRED,
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["completed"] },
      stopReason: { type: "string", maxLength: MAX_TITLE },
    },
    required: [...BASE_REQUIRED, "stopReason"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: { ...BASE_PROPERTIES, type: { type: "string", enum: ["cancelled"] } },
    required: BASE_REQUIRED,
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["failed"] },
      message: { type: "string", maxLength: MAX_MESSAGE },
    },
    required: [...BASE_REQUIRED, "message"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["process_exited"] },
      code: { anyOf: [{ type: "integer" }, { type: "null" }] },
      signal: NULLABLE_STRING,
      intentional: { type: "boolean" },
    },
    required: [...BASE_REQUIRED, "code", "signal", "intentional"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["assistant_chunk"] },
      delta: { type: "string", maxLength: MAX_TEXT },
    },
    required: [...BASE_REQUIRED, "delta"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["assistant_completed"] },
      text: { type: "string", maxLength: MAX_TEXT },
    },
    required: [...BASE_REQUIRED, "text"],
    additionalProperties: false,
  },
  {
    // Exactly { active }: a payload carrying thought text fails validation.
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["reasoning_activity"] },
      active: { type: "boolean" },
    },
    required: [...BASE_REQUIRED, "active"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["plan_updated"] },
      entries: {
        type: "array",
        maxItems: MAX_PLAN_ENTRIES,
        items: PLAN_ENTRY,
      },
    },
    required: [...BASE_REQUIRED, "entries"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["tool_started"] },
      toolCallId: { type: "string", maxLength: MAX_TITLE },
      title: { type: "string", maxLength: MAX_TITLE },
      kind: { type: "string", maxLength: MAX_TITLE },
      status: { type: "string", enum: TOOL_STATUS },
    },
    required: [...BASE_REQUIRED, "toolCallId", "title", "kind", "status"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["tool_updated"] },
      toolCallId: { type: "string", maxLength: MAX_TITLE },
      status: { type: "string", enum: TOOL_STATUS },
      title: { type: "string", maxLength: MAX_TITLE },
      kind: { type: "string", maxLength: MAX_TITLE },
      path: { type: "string", maxLength: MAX_PATH },
      diff: TOOL_DIFF,
    },
    required: [...BASE_REQUIRED, "toolCallId"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["tool_completed"] },
      toolCallId: { type: "string", maxLength: MAX_TITLE },
    },
    required: [...BASE_REQUIRED, "toolCallId"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["tool_failed"] },
      toolCallId: { type: "string", maxLength: MAX_TITLE },
      message: { type: "string", maxLength: MAX_MESSAGE },
    },
    required: [...BASE_REQUIRED, "toolCallId"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      ...PERMISSION_PROPERTIES,
      type: { type: "string", enum: ["permission_requested"] },
    },
    required: [...BASE_REQUIRED, ...PERMISSION_REQUIRED],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      ...PERMISSION_PROPERTIES,
      type: { type: "string", enum: ["permission_approved"] },
    },
    required: [...BASE_REQUIRED, ...PERMISSION_REQUIRED],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      ...PERMISSION_PROPERTIES,
      type: { type: "string", enum: ["permission_rejected"] },
    },
    required: [...BASE_REQUIRED, ...PERMISSION_REQUIRED],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      ...PERMISSION_PROPERTIES,
      type: { type: "string", enum: ["permission_timed_out"] },
    },
    required: [...BASE_REQUIRED, ...PERMISSION_REQUIRED],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["usage_updated"] },
      contextUsed: { type: "number", minimum: 0 },
      contextSize: { type: "number", minimum: 0 },
      cost: { anyOf: [COST, { type: "null" }] },
    },
    required: [...BASE_REQUIRED, "contextUsed", "contextSize", "cost"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["retrying"] },
      attempt: { type: "integer", minimum: 0 },
      message: { type: "string", maxLength: MAX_MESSAGE },
    },
    required: [...BASE_REQUIRED, "attempt"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["warning"] },
      message: { type: "string", maxLength: MAX_MESSAGE },
    },
    required: [...BASE_REQUIRED, "message"],
    additionalProperties: false,
  },
  {
    type: "object",
    properties: {
      ...BASE_PROPERTIES,
      type: { type: "string", enum: ["error"] },
      message: { type: "string", maxLength: MAX_MESSAGE },
    },
    required: [...BASE_REQUIRED, "message"],
    additionalProperties: false,
  },
] as const;

/** Wire schema of the `activity` event (one object per variant). */
const ACTIVITY_EVENT_SCHEMA = {
  type: "object",
  oneOf: EVENT_VARIANTS,
} as const;

const INVOCATION_SUMMARY = {
  type: "object",
  properties: {
    invocationId: { type: "string", minLength: 1, maxLength: MAX_IDENTIFIER },
    opencodeSessionID: { type: "string", minLength: 1, maxLength: MAX_IDENTIFIER },
    status: {
      type: "string",
      enum: ["running", "cancelling", "completed", "cancelled", "failed", "exited"],
    },
    startedAt: { type: "number", minimum: 0 },
    lastSeq: { type: "integer", minimum: 0 },
    closed: { type: "boolean" },
  },
  required: [
    "invocationId",
    "opencodeSessionID",
    "status",
    "startedAt",
    "lastSeq",
    "closed",
  ],
  additionalProperties: false,
} as const;

const EMPTY_INPUT = {
  type: "object",
  // No `properties` key: `additionalProperties: false` makes the only valid
  // input an empty object, without emitting a `{}` type in the declarations.
  required: [],
  additionalProperties: false,
} as const;

const INVOCATION_LIST_OUTPUT = {
  type: "object",
  properties: {
    invocations: {
      type: "array",
      maxItems: 50,
      items: INVOCATION_SUMMARY,
    },
  },
  required: ["invocations"],
  additionalProperties: false,
} as const;

const INVOCATION_ID_INPUT = {
  type: "object",
  properties: {
    invocationId: { type: "string", minLength: 1, maxLength: MAX_IDENTIFIER },
  },
  required: ["invocationId"],
  additionalProperties: false,
} as const;

const EVENTS_ARRAY = {
  type: "array",
  maxItems: 200,
  items: ACTIVITY_EVENT_SCHEMA,
} as const;

const SNAPSHOT_OUTPUT = {
  type: "object",
  properties: {
    invocation: INVOCATION_SUMMARY,
    events: EVENTS_ARRAY,
  },
  required: ["invocation", "events"],
  additionalProperties: false,
} as const;

const EVENTS_AFTER_INPUT = {
  type: "object",
  properties: {
    invocationId: { type: "string", minLength: 1, maxLength: MAX_IDENTIFIER },
    // 0 means "from the start": store sequence numbers start at 1.
    afterSeq: { type: "integer", minimum: 0 },
  },
  required: ["invocationId", "afterSeq"],
  additionalProperties: false,
} as const;

const EVENTS_AFTER_OUTPUT = {
  type: "object",
  properties: { events: EVENTS_ARRAY },
  required: ["events"],
  additionalProperties: false,
} as const;

const HANDSHAKE_OUTPUT = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    plugin: { type: "string", minLength: 1, maxLength: MAX_IDENTIFIER },
    version: { type: "string", minLength: 1, maxLength: 64 },
  },
  required: ["ok", "plugin", "version"],
  additionalProperties: false,
} as const;

/**
 * The shared portable definition. `as const satisfies Rpc.PortableDefinition`
 * is the exact shape proven to typecheck on both entrypoints (research/rpc.md
 * (g)); the type-only import is erased, so `dist/rpc.js` stays dependency-free.
 */
export const VIBE_ACTIVITY_RPC = {
  id: VIBE_ACTIVITY_RPC_ID,
  methods: {
    listInvocations: {
      input: EMPTY_INPUT,
      output: INVOCATION_LIST_OUTPUT,
    },
    getSnapshot: {
      input: INVOCATION_ID_INPUT,
      output: SNAPSHOT_OUTPUT,
    },
    getEventsAfter: {
      input: EVENTS_AFTER_INPUT,
      output: EVENTS_AFTER_OUTPUT,
    },
    getLatestState: {
      input: EMPTY_INPUT,
      output: INVOCATION_LIST_OUTPUT,
    },
    handshake: {
      input: EMPTY_INPUT,
      output: HANDSHAKE_OUTPUT,
    },
  },
  events: {
    activity: { schema: ACTIVITY_EVENT_SCHEMA },
  },
} as const satisfies Rpc.PortableDefinition;

/** Reported values of the `handshake` method. */
export const VIBE_ACTIVITY_HANDSHAKE = {
  ok: true,
  plugin: VIBE_ACTIVITY_RPC_ID,
  version: VIBE_ACTIVITY_VERSION,
} as const;
