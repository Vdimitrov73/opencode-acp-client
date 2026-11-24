/**
 * Pure SessionUpdate -> ViewState reducer (docs/architecture.md 7.4 and 8).
 *
 * The reducer is total over the SDK v1 `SessionUpdate` union: every variant has
 * an explicit case and the `default` branch is statically unreachable (`never`)
 * yet still handles a runtime tag from a newer SDK by recording an audit entry
 * and a visible `unknown` segment instead of throwing.
 *
 * No I/O and no clock: callers pass `now` and a monotonic `sequence` so ids are
 * deterministic and every produced value stays JSON-serializable.
 */

import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type {
  AvailableCommand,
  ConfigOption,
  ConnectionStatus,
  ContextUsage,
  DiffSegment,
  ErrorSegment,
  MessageEntry,
  NoticeSegment,
  PlanEntry,
  PlanSegment,
  Segment,
  SessionId,
  StopReason,
  ToolCallLocation,
  ToolCallSegment,
  ToolCallStatus,
  ToolKind,
  UnknownSegment,
  Usage,
  ViewState,
} from "../core/index.js";
import { toSessionId, toToolCallId } from "../core/index.js";
import {
  appendReasoningSegment,
  appendTextSegment,
  capExcerpt,
  countChangedLines,
  removeSegments,
  upsertSegment,
} from "./segments.js";
import { addErrorSegment, addUnknownRecord } from "./unknown.js";

export const DEFAULT_MAX_FINALIZED_MESSAGES = 500;

/**
 * Stable id of the single ephemeral usage status segment. `usage_update` and a
 * notice titled `Context usage` both write this id, so the status is replaced
 * in place instead of appending one line per report (vibe 3.1.2 sends usage
 * several times per turn).
 */
export const USAGE_SEGMENT_ID = "usage:current";
export const CONTEXT_USAGE_TITLE = "Context usage";

export interface ReduceOptions {
  readonly now: number;
  readonly sequence: number;
  readonly maxTextChars?: number;
  readonly maxFinalizedMessages?: number;
  readonly maxUnknownUpdates?: number;
}

type UpdateTag = SessionUpdate["sessionUpdate"];
type JsonRecord = Readonly<Record<string, unknown>>;
type SessionReduceContext = ReduceOptions & { readonly sessionId: SessionId };

const STOP_TITLES: Readonly<Record<StopReason, string>> = {
  end_turn: "Turn finished",
  max_tokens: "Stopped: token limit reached",
  max_turn_requests: "Stopped: request limit reached",
  refusal: "Stopped: agent refused",
  cancelled: "Turn cancelled",
};

export function initialViewState(projectDir = ""): ViewState {
  return {
    connection: { status: "idle", detail: null },
    agent: null,
    protocolVersion: null,
    capabilities: null,
    projectDir,
    sessions: [],
    activeSessionId: null,
    sessionTitle: null,
    conversation: { finalized: [], tail: null },
    toolCalls: {},
    plan: [],
    permissions: [],
    commands: [],
    configOptions: [],
    usage: null,
    lastStopReason: null,
    unknownUpdates: [],
    errors: [],
  };
}

// ---------------------------------------------------------------------------
// Validation helpers: missing/null means "absent" (defaulted), while a wrong
// non-null type throws so the store can record one error without corrupting
// the rest of the state.
// ---------------------------------------------------------------------------

function asRecord(value: unknown, field: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${field} must be an object`);
  }
  return value as JsonRecord;
}

function readRequiredString(record: JsonRecord, field: string): string {
  const value = record[field];
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string`);
  }
  return value;
}

/** Missing or explicitly null -> null; a present non-string throws. */
function readOptionalString(record: JsonRecord, field: string): string | null {
  const value = record[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string`);
  }
  return value;
}

/** Missing -> undefined, null -> null (used where null clears a value). */
function readNullableString(
  record: JsonRecord,
  field: string,
): string | null | undefined {
  const value = record[field];
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string or null`);
  }
  return value;
}

function readRequiredNumber(record: JsonRecord, field: string): number {
  const value = record[field];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a number`);
  }
  return value;
}

function readOptionalNumber(
  record: JsonRecord,
  field: string,
): number | null {
  const value = record[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a number`);
  }
  return value;
}

function stringifyExcerpt(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// Segment builders
// ---------------------------------------------------------------------------

function unknownSegment(
  tag: string,
  raw: unknown,
  ctx: ReduceOptions,
  suffix = "",
): UnknownSegment {
  return {
    id: `unknown:${ctx.sequence}${suffix}:${tag}`,
    kind: "unknown",
    finalized: false,
    tag,
    raw,
  };
}

function setTail(state: ViewState, tail: MessageEntry): ViewState {
  return {
    ...state,
    conversation: { finalized: state.conversation.finalized, tail },
  };
}

function capFinalized(
  entries: readonly MessageEntry[],
  max: number,
): readonly MessageEntry[] {
  if (entries.length <= max) {
    return entries;
  }
  return entries.slice(entries.length - max);
}

function finalizeEntry(tail: MessageEntry, stopReason: StopReason | null): MessageEntry {
  return {
    ...tail,
    stopReason,
    segments: tail.segments.map((segment) => ({ ...segment, finalized: true })),
  };
}

function finalizeTail(
  state: ViewState,
  stopReason: StopReason | null,
  ctx: ReduceOptions,
): ViewState {
  const tail = state.conversation.tail;
  if (tail === null) {
    return state;
  }
  const finalized = capFinalized(
    [...state.conversation.finalized, finalizeEntry(tail, stopReason)],
    ctx.maxFinalizedMessages ?? DEFAULT_MAX_FINALIZED_MESSAGES,
  );
  const toolCalls: Record<string, ToolCallSegment> = {};
  for (const [id, toolCall] of Object.entries(state.toolCalls)) {
    toolCalls[id] = toolCall.finalized ? toolCall : { ...toolCall, finalized: true };
  }
  return {
    ...state,
    conversation: { finalized, tail: null },
    toolCalls,
  };
}

/** Ensure a streaming tail for `role`, finalizing a tail of another role first. */
function ensureTail(
  state: ViewState,
  role: "user" | "agent",
  ctx: ReduceOptions,
): { readonly state: ViewState; readonly tail: MessageEntry } {
  const current = state.conversation.tail;
  if (current !== null && current.role === role) {
    return { state, tail: current };
  }
  const base = current === null ? state : finalizeTail(state, null, ctx);
  const tail: MessageEntry = {
    id: `local:${ctx.sequence}:${role}`,
    role,
    segments: [],
    stopReason: null,
    createdAt: ctx.now,
  };
  return {
    state: {
      ...base,
      conversation: { finalized: base.conversation.finalized, tail },
    },
    tail,
  };
}

function appendNotice(
  state: ViewState,
  ctx: ReduceOptions,
  notice: { severity: string; title: string; description: string | null },
): ViewState {
  const { state: withTail, tail } = ensureTail(state, "agent", ctx);
  const segment: NoticeSegment = {
    id: `notice:${ctx.sequence}`,
    kind: "notice",
    finalized: false,
    severity: notice.severity,
    title: notice.title,
    description: notice.description,
  };
  return setTail(withTail, { ...tail, segments: [...tail.segments, segment] });
}

/**
 * Replace-in-place notice for status slots that carry a single current value
 * (usage). Unlike `appendNotice`, a repeated update reuses `id` so the live
 * tail keeps exactly one segment for that status.
 */
function upsertNotice(
  state: ViewState,
  ctx: ReduceOptions,
  id: string,
  notice: { severity: string; title: string; description: string | null },
): ViewState {
  const { state: withTail, tail } = ensureTail(state, "agent", ctx);
  const segment: NoticeSegment = {
    id,
    kind: "notice",
    finalized: false,
    severity: notice.severity,
    title: notice.title,
    description: notice.description,
  };
  return setTail(withTail, {
    ...tail,
    segments: upsertSegment(tail.segments, segment),
  });
}

function appendUnknownSegment(
  state: ViewState,
  tag: string,
  raw: unknown,
  ctx: ReduceOptions,
): ViewState {
  const { state: withTail, tail } = ensureTail(state, "agent", ctx);
  return setTail(withTail, {
    ...tail,
    segments: [...tail.segments, unknownSegment(tag, raw, ctx)],
  });
}

/** Unknown update: audit record plus a visible `unknown` segment preserving raw. */
export function recordUnknown(
  state: ViewState,
  tag: string,
  raw: unknown,
  ctx: ReduceOptions,
): ViewState {
  const audited: ViewState = {
    ...state,
    unknownUpdates: addUnknownRecord(
      state.unknownUpdates,
      { tag, at: ctx.now },
      ctx.maxUnknownUpdates,
    ),
  };
  return appendUnknownSegment(audited, tag, raw, ctx);
}

export function recordError(
  state: ViewState,
  error: unknown,
  ctx: ReduceOptions,
): ViewState {
  const message = error instanceof Error ? error.message : String(error);
  const segment: ErrorSegment = {
    id: `error:${ctx.sequence}`,
    kind: "error",
    finalized: true,
    code: null,
    message: `State update failed: ${message}`,
    fatal: false,
  };
  return { ...state, errors: addErrorSegment(state.errors, segment) };
}

// ---------------------------------------------------------------------------
// Variant handlers
// ---------------------------------------------------------------------------

interface ChunkExtraction {
  readonly text: string;
  readonly extras: readonly Segment[];
}

function extractContentBlock(
  block: unknown,
  ctx: ReduceOptions,
  suffix: string,
): ChunkExtraction {
  const record = asRecord(block, "content");
  const type = record["type"];
  if (type === "text") {
    return { text: readRequiredString(record, "text"), extras: [] };
  }
  if (typeof type !== "string") {
    throw new TypeError("content.type must be a string");
  }
  // Images/audio/resources have no dedicated view-model segment: preserve them
  // verbatim in an inert placeholder rather than dropping the payload.
  return { text: "", extras: [unknownSegment(`content:${type}`, block, ctx, suffix)] };
}

function extractContentChunk(record: JsonRecord, ctx: ReduceOptions): ChunkExtraction {
  const content = record["content"];
  if (content === undefined || content === null) {
    return { text: "", extras: [] };
  }
  return extractContentBlock(content, ctx, "");
}

function parseContentBlocks(
  value: unknown,
  ctx: ReduceOptions,
): ChunkExtraction {
  if (!Array.isArray(value)) {
    throw new TypeError("content must be an array");
  }
  const parts: string[] = [];
  const extras: Segment[] = [];
  value.forEach((item, index) => {
    const parsed = extractContentBlock(item, ctx, `:${index}`);
    if (parsed.text.length > 0) {
      parts.push(parsed.text);
    }
    extras.push(...parsed.extras);
  });
  return { text: parts.join("\n"), extras };
}

function applyChunk(
  state: ViewState,
  record: JsonRecord,
  ctx: ReduceOptions,
  kind: "user" | "agent" | "thought",
): ViewState {
  const messageId = readOptionalString(record, "messageId") ?? "";
  const { text, extras } = extractContentChunk(record, ctx);
  const role = kind === "user" ? "user" : "agent";
  const { state: withTail, tail } = ensureTail(state, role, ctx);
  let segments = tail.segments;
  if (text.length > 0) {
    segments =
      kind === "thought"
        ? appendReasoningSegment(
            segments,
            `reasoning:${messageId}`,
            text,
            ctx.maxTextChars,
          )
        : appendTextSegment(
            segments,
            `text:${role}:${messageId}`,
            text,
            ctx.maxTextChars,
          );
  }
  for (const extra of extras) {
    segments = [...segments, extra];
  }
  return setTail(withTail, { ...tail, segments });
}

const TOOL_KINDS: ReadonlySet<string> = new Set<ToolKind>([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

function mapToolKind(value: string): ToolKind {
  return TOOL_KINDS.has(value) ? (value as ToolKind) : "other";
}

const TOOL_STATUSES: ReadonlySet<string> = new Set<ToolCallStatus>([
  "pending",
  "in_progress",
  "completed",
  "failed",
]);

function mapToolStatus(value: string): ToolCallStatus {
  return TOOL_STATUSES.has(value) ? (value as ToolCallStatus) : "pending";
}

function mapLocations(value: unknown): readonly ToolCallLocation[] {
  if (!Array.isArray(value)) {
    throw new TypeError("locations must be an array");
  }
  return value.map((item, index) => {
    const record = asRecord(item, `locations[${index}]`);
    return {
      path: readRequiredString(record, "path"),
      line: readOptionalNumber(record, "line"),
    };
  });
}

interface ParsedToolContent {
  readonly diffs: readonly DiffSegment[];
  readonly extras: readonly Segment[];
  readonly terminalId: string | null;
  readonly outputText: string;
}

function parseToolContent(
  value: unknown,
  toolCallId: string,
  ctx: ReduceOptions,
): ParsedToolContent {
  if (!Array.isArray(value)) {
    throw new TypeError("tool call content must be an array");
  }
  const diffs: DiffSegment[] = [];
  const extras: Segment[] = [];
  const outputParts: string[] = [];
  let terminalId: string | null = null;

  value.forEach((item, index) => {
    const record = asRecord(item, `content[${index}]`);
    const type = record["type"];
    if (typeof type !== "string") {
      throw new TypeError("content.type must be a string");
    }
    switch (type) {
      case "content": {
        const parsed = extractContentBlock(
          record["content"],
          ctx,
          `:${index}`,
        );
        if (parsed.text.length > 0) {
          outputParts.push(parsed.text);
        }
        extras.push(...parsed.extras);
        break;
      }
      case "diff": {
        const path = readRequiredString(record, "path");
        const oldText = readNullableString(record, "oldText") ?? null;
        const newText = readRequiredString(record, "newText");
        const counts = countChangedLines(oldText, newText);
        diffs.push({
          id: `diff:${toolCallId}:${path}`,
          kind: "diff",
          finalized: false,
          toolCallId: toToolCallId(toolCallId),
          path,
          oldText,
          newText,
          added: counts.added,
          removed: counts.removed,
        });
        break;
      }
      case "terminal": {
        terminalId = readRequiredString(record, "terminalId");
        break;
      }
      case "session":
        // Display-only reference to another session; the view model has no
        // field for it and the payload stays available on the raw update.
        break;
      default:
        extras.push(unknownSegment(`content:${type}`, item, ctx, `:${index}`));
        break;
    }
  });

  return {
    diffs,
    extras,
    terminalId,
    outputText: outputParts.join("\n"),
  };
}

function createToolCallSegment(
  toolCallId: string,
  record: JsonRecord,
  ctx: ReduceOptions,
): ToolCallSegment {
  const kind = readOptionalString(record, "kind");
  const status = readOptionalString(record, "status");
  const locations = record["locations"];
  return {
    id: `toolcall:${toolCallId}`,
    kind: "toolcall",
    finalized: false,
    toolCallId: toToolCallId(toolCallId),
    title: readOptionalString(record, "title") ?? "Tool call",
    name: readOptionalString(record, "name"),
    toolKind: kind === null ? "other" : mapToolKind(kind),
    status: status === null ? "pending" : mapToolStatus(status),
    locations:
      locations === undefined || locations === null ? [] : mapLocations(locations),
    rawInput: record["rawInput"] ?? null,
    outputExcerpt: capExcerpt(
      stringifyExcerpt(record["rawOutput"]),
      ctx.maxTextChars,
    ),
    terminalId: null,
  };
}

function patchToolCallSegment(
  base: ToolCallSegment,
  record: JsonRecord,
  ctx: ReduceOptions,
  parsed: ParsedToolContent | null,
): ToolCallSegment {
  let next: ToolCallSegment = base;

  const title = readNullableString(record, "title");
  if (title !== undefined && title !== null) {
    next = { ...next, title };
  }
  const name = readNullableString(record, "name");
  if (name !== undefined && name !== null) {
    next = { ...next, name };
  }
  const kind = readNullableString(record, "kind");
  if (kind !== undefined && kind !== null) {
    next = { ...next, toolKind: mapToolKind(kind) };
  }
  const status = readNullableString(record, "status");
  if (status !== undefined && status !== null) {
    next = { ...next, status: mapToolStatus(status) };
  }
  const locations = record["locations"];
  if (locations !== undefined && locations !== null) {
    next = { ...next, locations: mapLocations(locations) };
  }
  if ("rawInput" in record) {
    next = { ...next, rawInput: record["rawInput"] ?? null };
  }
  if ("rawOutput" in record) {
    next = {
      ...next,
      outputExcerpt: capExcerpt(
        stringifyExcerpt(record["rawOutput"]),
        ctx.maxTextChars,
      ),
    };
  }
  if (parsed !== null) {
    // A content array replaces the whole collection.
    next = {
      ...next,
      terminalId: parsed.terminalId,
      outputExcerpt: capExcerpt(parsed.outputText, ctx.maxTextChars),
    };
  }
  return next;
}

function applyToolCall(
  state: ViewState,
  record: JsonRecord,
  ctx: ReduceOptions,
): ViewState {
  const toolCallId =
    readOptionalString(record, "toolCallId") ?? `tool-${ctx.sequence}`;
  const { state: withTail, tail } = ensureTail(state, "agent", ctx);
  const existing = state.toolCalls[toolCallId];
  const base = existing ?? createToolCallSegment(toolCallId, record, ctx);

  const content = record["content"];
  const parsed =
    content === undefined || content === null
      ? null
      : parseToolContent(content, toolCallId, ctx);

  const patched = patchToolCallSegment(base, record, ctx, parsed);
  const nextSegment: ToolCallSegment = { ...patched, finalized: base.finalized };

  const inTail = tail.segments.some((segment) => segment.id === nextSegment.id);
  let segments = tail.segments;
  if (!nextSegment.finalized || inTail) {
    segments = upsertSegment(segments, nextSegment);
  }
  if (parsed !== null) {
    if (!nextSegment.finalized || inTail) {
      segments = removeSegments(
        segments,
        (segment) =>
          segment.kind === "diff" && segment.toolCallId === nextSegment.toolCallId,
      );
      for (const diff of parsed.diffs) {
        segments = upsertSegment(segments, diff);
      }
      for (const extra of parsed.extras) {
        segments = [...segments, extra];
      }
    }
  }

  const withMap: ViewState = {
    ...withTail,
    toolCalls: { ...withTail.toolCalls, [toolCallId]: nextSegment },
  };
  return setTail(withMap, { ...tail, segments });
}

function mapPlanEntries(value: unknown): readonly PlanEntry[] {
  if (!Array.isArray(value)) {
    throw new TypeError("plan entries must be an array");
  }
  return value.map((item, index) => {
    const record = asRecord(item, `entries[${index}]`);
    const status = readOptionalString(record, "status");
    const priority = readOptionalString(record, "priority");
    return {
      content: readOptionalString(record, "content") ?? "",
      status:
        status === "in_progress" || status === "completed" ? status : "pending",
      priority:
        priority === "low" || priority === "high" ? priority : "medium",
    };
  });
}

function applyPlan(
  state: ViewState,
  entries: readonly PlanEntry[],
  ctx: SessionReduceContext,
): ViewState {
  const { state: withTail, tail } = ensureTail(state, "agent", ctx);
  const segments = tail.segments.filter((segment) => segment.kind !== "plan");
  const segment: PlanSegment = {
    id: `plan:${ctx.sessionId}:${ctx.sequence}`,
    kind: "plan",
    finalized: false,
    entries,
  };
  return setTail(
    { ...withTail, plan: entries },
    { ...tail, segments: [...segments, segment] },
  );
}

function applyPlanUpdate(
  state: ViewState,
  record: JsonRecord,
  ctx: SessionReduceContext,
): ViewState {
  const plan = asRecord(record["plan"], "plan");
  const type = plan["type"];
  if (type === "items") {
    return applyPlan(state, mapPlanEntries(plan["entries"]), ctx);
  }
  if (type === "markdown") {
    // No structured entries to render; preserve the raw payload visibly and in
    // the audit list rather than inventing plan entries.
    return recordUnknown(state, "plan_update:markdown", record, ctx);
  }
  throw new TypeError("plan.type must be items or markdown");
}

function applyPlanRemoved(state: ViewState): ViewState {
  const tail = state.conversation.tail;
  if (tail === null) {
    return { ...state, plan: [] };
  }
  return {
    ...state,
    plan: [],
    conversation: {
      finalized: state.conversation.finalized,
      tail: {
        ...tail,
        segments: tail.segments.filter((segment) => segment.kind !== "plan"),
      },
    },
  };
}

function mapCommands(value: unknown): readonly AvailableCommand[] {
  if (!Array.isArray(value)) {
    throw new TypeError("availableCommands must be an array");
  }
  return value.map((item, index) => {
    const record = asRecord(item, `availableCommands[${index}]`);
    const input = record["input"];
    let hint: string | null = null;
    if (input !== undefined && input !== null) {
      hint = readRequiredString(asRecord(input, "input"), "hint");
    }
    return {
      name: readRequiredString(record, "name"),
      description: readOptionalString(record, "description") ?? "",
      input: hint,
    };
  });
}

function mapConfigOptions(value: unknown): readonly ConfigOption[] {
  if (!Array.isArray(value)) {
    throw new TypeError("configOptions must be an array");
  }
  return value.map((item, index) => {
    const record = asRecord(item, `configOptions[${index}]`);
    const currentValue = record["currentValue"];
    if (typeof currentValue !== "string" && typeof currentValue !== "boolean") {
      throw new TypeError("config option currentValue must be a string or boolean");
    }
    return {
      id: readRequiredString(record, "id"),
      name: readRequiredString(record, "name"),
      type: readRequiredString(record, "type"),
      value: currentValue,
    };
  });
}

function applySessionInfo(state: ViewState, record: JsonRecord): ViewState {
  const title = readNullableString(record, "title");
  if (title === undefined) {
    return state;
  }
  const activeSessionId = state.activeSessionId;
  const sessions =
    activeSessionId === null
      ? state.sessions
      : state.sessions.map((session) =>
          session.sessionId === activeSessionId ? { ...session, title } : session,
        );
  return { ...state, sessionTitle: title, sessions };
}

function applyUsage(
  state: ViewState,
  record: JsonRecord,
  ctx: ReduceOptions,
): ViewState {
  const used = readRequiredNumber(record, "used");
  const size = readRequiredNumber(record, "size");
  let description = `${used} of ${size} context tokens`;
  let cost: ContextUsage["cost"] = null;
  const rawCost = record["cost"];
  if (rawCost !== undefined && rawCost !== null) {
    const costRecord = asRecord(rawCost, "cost");
    const amount = readRequiredNumber(costRecord, "amount");
    const currency = readRequiredString(costRecord, "currency");
    cost = { amount, currency };
    description += `, ${amount} ${currency}`;
  }
  // Ephemeral status: the numeric report replaces ViewState.usage and the
  // notice segment replaces the previous one at the same stable id, so N
  // usage_update notifications render exactly one usage line.
  const usage: ContextUsage = { contextUsed: used, contextSize: size, cost };
  return upsertNotice({ ...state, usage }, ctx, USAGE_SEGMENT_ID, {
    severity: "info",
    title: CONTEXT_USAGE_TITLE,
    description,
  });
}

/**
 * A notice is a distinct event and stays append-only, except the `Context
 * usage` title: vibe pairs it with `usage_update` for the same report, so it
 * maps onto the one ephemeral usage status instead of adding a second line.
 * Only `usage_update` carries numbers, so this path never rewrites
 * `ViewState.usage`.
 */
function applyNotice(
  state: ViewState,
  record: JsonRecord,
  ctx: ReduceOptions,
): ViewState {
  const title = readRequiredString(record, "title");
  const notice = {
    severity: readOptionalString(record, "severity") ?? "info",
    title,
    description: readNullableString(record, "description") ?? null,
  };
  return title === CONTEXT_USAGE_TITLE
    ? upsertNotice(state, ctx, USAGE_SEGMENT_ID, notice)
    : appendNotice(state, ctx, notice);
}

function applyCompactionChunk(
  state: ViewState,
  record: JsonRecord,
  ctx: ReduceOptions,
): ViewState {
  const compactionId = readRequiredString(record, "compactionId");
  const { text, extras } = extractContentChunk(record, ctx);
  const { state: withTail, tail } = ensureTail(state, "agent", ctx);
  let segments = tail.segments;
  if (text.length > 0) {
    segments = appendTextSegment(
      segments,
      `compaction:${compactionId}:summary`,
      text,
      ctx.maxTextChars,
    );
  }
  for (const extra of extras) {
    segments = [...segments, extra];
  }
  return setTail(withTail, { ...tail, segments });
}

function applySessionMessage(
  state: ViewState,
  record: JsonRecord,
  ctx: ReduceOptions,
): ViewState {
  const content = record["content"];
  const parsed =
    content === undefined || content === null
      ? { text: "", extras: [] }
      : parseContentBlocks(content, ctx);
  const withNotice = appendNotice(state, ctx, {
    severity: "info",
    title: "Session message",
    description: parsed.text.length > 0 ? parsed.text : null,
  });
  if (parsed.extras.length === 0) {
    return withNotice;
  }
  const tail = withNotice.conversation.tail;
  if (tail === null) {
    return withNotice;
  }
  return setTail(withNotice, {
    ...tail,
    segments: [...tail.segments, ...parsed.extras],
  });
}

function applySessionMessageChunk(
  state: ViewState,
  record: JsonRecord,
  ctx: ReduceOptions,
): ViewState {
  const messageId = readOptionalString(record, "messageId") ?? "";
  const { text, extras } = extractContentChunk(record, ctx);
  const { state: withTail, tail } = ensureTail(state, "agent", ctx);
  let segments = tail.segments;
  if (text.length > 0) {
    segments = appendTextSegment(
      segments,
      `session-message:${messageId}:text`,
      text,
      ctx.maxTextChars,
    );
  }
  for (const extra of extras) {
    segments = [...segments, extra];
  }
  return setTail(withTail, { ...tail, segments });
}

// ---------------------------------------------------------------------------
// Public reducer entry point
// ---------------------------------------------------------------------------

export function reduceSessionUpdate(
  state: ViewState,
  sessionId: string,
  raw: unknown,
  options: ReduceOptions,
): ViewState {
  const record = asRecord(raw, "session/update");
  const rawTag = record["sessionUpdate"];
  if (typeof rawTag !== "string" || rawTag.length === 0) {
    throw new TypeError("session/update is missing a string sessionUpdate tag");
  }
  const tag = rawTag as UpdateTag;
  const ctx: SessionReduceContext = {
    ...options,
    sessionId: toSessionId(sessionId),
  };

  // The view model tracks one visible session; adopt the first one and keep
  // applying updates for it while the session manager filters routing.
  const adopted: ViewState =
    state.activeSessionId === null
      ? { ...state, activeSessionId: ctx.sessionId }
      : state;

  switch (tag) {
    case "user_message_chunk":
      return applyChunk(adopted, record, ctx, "user");
    case "agent_message_chunk":
      return applyChunk(adopted, record, ctx, "agent");
    case "agent_thought_chunk":
      return applyChunk(adopted, record, ctx, "thought");
    case "tool_call":
    case "tool_call_update":
      return applyToolCall(adopted, record, ctx);
    case "plan":
      return applyPlan(adopted, mapPlanEntries(record["entries"]), ctx);
    case "plan_update":
      return applyPlanUpdate(adopted, record, ctx);
    case "plan_removed":
      return applyPlanRemoved(adopted);
    case "available_commands_update":
      return {
        ...adopted,
        commands: mapCommands(record["availableCommands"]),
      };
    case "current_mode_update":
      return appendNotice(adopted, ctx, {
        severity: "info",
        title: "Mode changed",
        description: readRequiredString(record, "currentModeId"),
      });
    case "config_option_update":
      return {
        ...adopted,
        configOptions: mapConfigOptions(record["configOptions"]),
      };
    case "session_info_update":
      return applySessionInfo(adopted, record);
    case "usage_update":
      return applyUsage(adopted, record, ctx);
    case "notice":
      return applyNotice(adopted, record, ctx);
    case "compaction_update": {
      const status = readRequiredString(record, "status");
      return appendNotice(adopted, ctx, {
        severity:
          status === "failed" ? "error" : status === "cancelled" ? "warning" : "info",
        title: `Context compaction: ${status}`,
        description: readNullableString(record, "error") ?? null,
      });
    }
    case "compaction_summary_chunk":
      return applyCompactionChunk(adopted, record, ctx);
    case "subagent_update": {
      const childId = readRequiredString(record, "sessionId");
      return appendNotice(adopted, ctx, {
        severity: "info",
        title: `Subagent: ${readOptionalString(record, "title") ?? childId}`,
        description: readNullableString(record, "description") ?? null,
      });
    }
    case "session_message":
      return applySessionMessage(adopted, record, ctx);
    case "session_message_chunk":
      return applySessionMessageChunk(adopted, record, ctx);
    default: {
      // Compile-time exhaustiveness: a new SDK variant fails this assignment
      // until it gets a case above; at runtime an unknown tag still lands here.
      const exhaustive: never = tag;
      return recordUnknown(adopted, exhaustive as string, raw, ctx);
    }
  }
}

// ---------------------------------------------------------------------------
// Connection, session metadata, turn completion
// ---------------------------------------------------------------------------

export function setConnectionState(
  state: ViewState,
  status: ConnectionStatus,
  detail: string | null = null,
): ViewState {
  return { ...state, connection: { status, detail } };
}

export function setSessionInfoState(
  state: ViewState,
  sessionId: string,
  cwd: string,
  title: string | null,
): ViewState {
  const id = toSessionId(sessionId);
  const existing = state.sessions.find((session) => session.sessionId === id);
  const session = {
    sessionId: id,
    cwd,
    title,
    updatedAt: existing?.updatedAt ?? null,
  };
  const sessions = existing
    ? state.sessions.map((item) => (item.sessionId === id ? session : item))
    : [...state.sessions, session];
  return {
    ...state,
    activeSessionId: id,
    sessionTitle: title,
    projectDir: cwd.length > 0 ? cwd : state.projectDir,
    sessions,
  };
}

function appendStopRow(
  state: ViewState,
  stopReason: StopReason,
  ctx: ReduceOptions,
): ViewState {
  const severity =
    stopReason === "cancelled"
      ? "warning"
      : stopReason === "refusal"
        ? "error"
        : "warning";
  const entry: MessageEntry = {
    id: `local:${ctx.sequence}:stop`,
    role: "system",
    segments: [
      {
        id: `notice:${ctx.sequence}:stop`,
        kind: "notice",
        finalized: true,
        severity,
        title: STOP_TITLES[stopReason],
        description: null,
      },
    ],
    stopReason: null,
    createdAt: ctx.now,
  };
  return {
    ...state,
    conversation: {
      finalized: capFinalized(
        [...state.conversation.finalized, entry],
        ctx.maxFinalizedMessages ?? DEFAULT_MAX_FINALIZED_MESSAGES,
      ),
      tail: null,
    },
  };
}

export function finishTurnState(
  state: ViewState,
  stopReason: StopReason,
  usage: Usage | null | undefined,
  ctx: ReduceOptions,
): ViewState {
  const withUsage: ViewState =
    usage === undefined || usage === null ? state : { ...state, usage };
  const finalized = finalizeTail(withUsage, stopReason, ctx);
  const withStop: ViewState = { ...finalized, lastStopReason: stopReason };
  if (stopReason === "end_turn") {
    return withStop;
  }
  return appendStopRow(withStop, stopReason, ctx);
}

export function cancelTurnState(state: ViewState, ctx: ReduceOptions): ViewState {
  const tail = state.conversation.tail;
  let next = state;
  if (tail !== null) {
    const segments: readonly Segment[] = [
      ...tail.segments.map((segment) =>
        segment.kind === "toolcall" &&
        (segment.status === "pending" || segment.status === "in_progress")
          ? { ...segment, status: "cancelled" as const }
          : segment,
      ),
      {
        id: `notice:${ctx.sequence}:cancelled`,
        kind: "notice",
        finalized: false,
        severity: "warning",
        title: "Turn cancelled",
        description: null,
      },
    ];
    next = {
      ...state,
      conversation: {
        finalized: state.conversation.finalized,
        tail: { ...tail, segments },
      },
    };
  }
  const toolCalls: Record<string, ToolCallSegment> = {};
  for (const [id, toolCall] of Object.entries(next.toolCalls)) {
    toolCalls[id] =
      toolCall.status === "pending" || toolCall.status === "in_progress"
        ? { ...toolCall, status: "cancelled" }
        : toolCall;
  }
  next = { ...next, toolCalls };
  return finishTurnState(next, "cancelled", undefined, ctx);
}
