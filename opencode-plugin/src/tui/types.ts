/**
 * Local, narrow views of the shared activity wire contract
 * (architecture.md rev 2 section 5, src/rpc.ts rev 4).
 *
 * The shared definition uses plain JSON-Schema, so both RPC entries infer
 * `unknown` payloads (research/rpc.md (g)). The host validates emit and method
 * output at runtime; this module narrows the validated payloads into the
 * shapes the panel renders, field by field, without a cast and without `any`.
 *
 * Reasoning text has no field here: `reasoning_activity` carries `active`
 * only, and no other variant may carry reasoning text (DoD 16).
 */

import { VIBE_ACTIVITY_EVENT_TYPES } from "../rpc.js";

export type ActivityEventType = (typeof VIBE_ACTIVITY_EVENT_TYPES)[number];

const EVENT_TYPES: ReadonlySet<string> = new Set(VIBE_ACTIVITY_EVENT_TYPES);

export type InvocationStatus =
  | "running"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed"
  | "exited";

const INVOCATION_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "cancelling",
  "completed",
  "cancelled",
  "failed",
  "exited",
]);

export interface PlanEntry {
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly priority: "low" | "medium" | "high";
}

export interface ToolDiff {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly added: number;
  readonly removed: number;
}

export interface Cost {
  readonly amount: number;
  readonly currency: string;
}

/**
 * One validated wire event. Every non-base field is optional because the
 * mapping to event type is done in `src/vibe/activity.ts`; consumers read only
 * the fields their variant defines.
 */
export interface ActivityEvent {
  readonly invocationId: string;
  readonly at: number;
  readonly sessionId?: string;
  readonly opencodeSessionID: string;
  readonly seq: number;
  readonly type: ActivityEventType;
  readonly pid?: number;
  readonly protocolVersion?: number;
  readonly agentName?: string;
  readonly agentVersion?: string;
  readonly cwd?: string;
  readonly stopReason?: string;
  readonly message?: string;
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly intentional?: boolean;
  readonly delta?: string;
  readonly text?: string;
  readonly active?: boolean;
  readonly entries?: readonly PlanEntry[];
  readonly toolCallId?: string;
  readonly title?: string;
  readonly kind?: string;
  readonly status?: string;
  readonly path?: string;
  readonly diff?: ToolDiff;
  readonly requestId?: string;
  readonly contextUsed?: number;
  readonly contextSize?: number;
  readonly cost?: Cost | null;
  readonly attempt?: number;
}

export interface InvocationSummary {
  readonly invocationId: string;
  readonly opencodeSessionID: string;
  readonly status: InvocationStatus;
  readonly startedAt: number;
  readonly lastSeq: number;
  readonly closed: boolean;
}

export interface InvocationSnapshot {
  readonly invocation: InvocationSummary;
  readonly events: readonly ActivityEvent[];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function readEventType(value: unknown): ActivityEventType | undefined {
  if (typeof value !== "string") return undefined;
  return EVENT_TYPES.has(value) ? (value as ActivityEventType) : undefined;
}

export function readInvocationStatus(value: unknown): InvocationStatus | undefined {
  if (typeof value !== "string") return undefined;
  return INVOCATION_STATUSES.has(value) ? (value as InvocationStatus) : undefined;
}

/** Terminal lifecycle variants; the invocation is closed from then on. */
export function isTerminalType(type: ActivityEventType): boolean {
  return (
    type === "completed" ||
    type === "cancelled" ||
    type === "failed" ||
    type === "process_exited"
  );
}

function readPlanEntry(value: unknown): PlanEntry | null {
  if (!isRecord(value)) return null;
  const content = readString(value["content"]);
  const status = readString(value["status"]);
  const priority = readString(value["priority"]);
  if (content === undefined || status === undefined || priority === undefined) {
    return null;
  }
  if (status !== "pending" && status !== "in_progress" && status !== "completed") {
    return null;
  }
  if (priority !== "low" && priority !== "medium" && priority !== "high") {
    return null;
  }
  return { content, status, priority };
}

function readToolDiff(value: unknown): ToolDiff | undefined {
  if (!isRecord(value)) return undefined;
  const path = readString(value["path"]);
  const newText = readString(value["newText"]);
  const added = readNumber(value["added"]);
  const removed = readNumber(value["removed"]);
  const rawOld = value["oldText"];
  const oldText = typeof rawOld === "string" ? rawOld : rawOld === null ? null : undefined;
  if (
    path === undefined ||
    newText === undefined ||
    added === undefined ||
    removed === undefined ||
    oldText === undefined
  ) {
    return undefined;
  }
  return { path, oldText, newText, added, removed };
}

function readCost(value: unknown): Cost | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const amount = readNumber(value["amount"]);
  const currency = readString(value["currency"]);
  if (amount === undefined || currency === undefined) return undefined;
  return { amount, currency };
}

/** Narrows one wire payload; anything malformed is dropped, never thrown. */
export function parseActivityEvent(value: unknown): ActivityEvent | null {
  if (!isRecord(value)) return null;
  const invocationId = readString(value["invocationId"]);
  const at = readNumber(value["at"]);
  const opencodeSessionID = readString(value["opencodeSessionID"]);
  const seq = readNumber(value["seq"]);
  const type = readEventType(value["type"]);
  if (
    invocationId === undefined ||
    invocationId.length === 0 ||
    at === undefined ||
    opencodeSessionID === undefined ||
    opencodeSessionID.length === 0 ||
    seq === undefined ||
    !Number.isInteger(seq) ||
    seq < 0 ||
    type === undefined
  ) {
    return null;
  }

  return {
    invocationId,
    at,
    opencodeSessionID,
    seq,
    type,
    ...optionalFields(value),
  };
}

function optionalFields(value: Record<string, unknown>): Partial<ActivityEvent> {
  const out: {
    -readonly [Key in keyof ActivityEvent]?: ActivityEvent[Key];
  } = {};
  const sessionId = readString(value["sessionId"]);
  if (sessionId !== undefined) out.sessionId = sessionId;
  const pid = readNumber(value["pid"]);
  if (pid !== undefined) out.pid = pid;
  const protocolVersion = readNumber(value["protocolVersion"]);
  if (protocolVersion !== undefined) out.protocolVersion = protocolVersion;
  const agentName = readString(value["agentName"]);
  if (agentName !== undefined) out.agentName = agentName;
  const agentVersion = readString(value["agentVersion"]);
  if (agentVersion !== undefined) out.agentVersion = agentVersion;
  const cwd = readString(value["cwd"]);
  if (cwd !== undefined) out.cwd = cwd;
  const stopReason = readString(value["stopReason"]);
  if (stopReason !== undefined) out.stopReason = stopReason;
  const message = readString(value["message"]);
  if (message !== undefined) out.message = message;
  if ("code" in value) {
    const code = value["code"];
    if (code === null) out.code = null;
    else if (readNumber(code) !== undefined) out.code = readNumber(code);
  }
  if ("signal" in value) {
    const signal = value["signal"];
    if (signal === null) out.signal = null;
    else if (readString(signal) !== undefined) out.signal = readString(signal);
  }
  const intentional = readBoolean(value["intentional"]);
  if (intentional !== undefined) out.intentional = intentional;
  const delta = readString(value["delta"]);
  if (delta !== undefined) out.delta = delta;
  const text = readString(value["text"]);
  if (text !== undefined) out.text = text;
  const active = readBoolean(value["active"]);
  if (active !== undefined) out.active = active;
  if (Array.isArray(value["entries"])) {
    const entries: PlanEntry[] = [];
    for (const raw of value["entries"]) {
      const entry = readPlanEntry(raw);
      if (entry !== null) entries.push(entry);
    }
    out.entries = entries;
  }
  const toolCallId = readString(value["toolCallId"]);
  if (toolCallId !== undefined) out.toolCallId = toolCallId;
  const title = readString(value["title"]);
  if (title !== undefined) out.title = title;
  const kind = readString(value["kind"]);
  if (kind !== undefined) out.kind = kind;
  const status = readString(value["status"]);
  if (status !== undefined) out.status = status;
  const path = readString(value["path"]);
  if (path !== undefined) out.path = path;
  const diff = readToolDiff(value["diff"]);
  if (diff !== undefined) out.diff = diff;
  const requestId = readString(value["requestId"]);
  if (requestId !== undefined) out.requestId = requestId;
  const contextUsed = readNumber(value["contextUsed"]);
  if (contextUsed !== undefined) out.contextUsed = contextUsed;
  const contextSize = readNumber(value["contextSize"]);
  if (contextSize !== undefined) out.contextSize = contextSize;
  const cost = readCost(value["cost"]);
  if (cost !== undefined) out.cost = cost;
  const attempt = readNumber(value["attempt"]);
  if (attempt !== undefined) out.attempt = attempt;
  return out;
}

export function parseInvocationSummary(value: unknown): InvocationSummary | null {
  if (!isRecord(value)) return null;
  const invocationId = readString(value["invocationId"]);
  const opencodeSessionID = readString(value["opencodeSessionID"]);
  const status = readInvocationStatus(value["status"]);
  const startedAt = readNumber(value["startedAt"]);
  const lastSeq = readNumber(value["lastSeq"]);
  const closed = readBoolean(value["closed"]);
  if (
    invocationId === undefined ||
    opencodeSessionID === undefined ||
    status === undefined ||
    startedAt === undefined ||
    lastSeq === undefined ||
    closed === undefined
  ) {
    return null;
  }
  return { invocationId, opencodeSessionID, status, startedAt, lastSeq, closed };
}

export function parseInvocationList(value: unknown): InvocationSummary[] {
  if (!isRecord(value) || !Array.isArray(value["invocations"])) return [];
  const out: InvocationSummary[] = [];
  for (const raw of value["invocations"]) {
    const summary = parseInvocationSummary(raw);
    if (summary !== null) out.push(summary);
  }
  return out;
}

export function parseEvents(value: unknown): ActivityEvent[] {
  const raw = isRecord(value) ? value["events"] : undefined;
  if (!Array.isArray(raw)) return [];
  const out: ActivityEvent[] = [];
  for (const item of raw) {
    const event = parseActivityEvent(item);
    if (event !== null) out.push(event);
  }
  return out;
}

export function parseSnapshot(value: unknown): InvocationSnapshot | null {
  if (!isRecord(value)) return null;
  const invocation = parseInvocationSummary(value["invocation"]);
  if (invocation === null) return null;
  return { invocation, events: parseEvents(value) };
}
