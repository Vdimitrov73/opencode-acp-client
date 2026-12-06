/**
 * Per-invocation activity model rendered by the panel (architecture.md rev 2
 * sections 4/10). Pure data: no UI, no RPC, no side effects beyond mutating one
 * bounded model, so both the client and the panel tests can use it.
 *
 * Bounds are deliberate: the panel is a view over a live stream and must not
 * grow without limit (AGENTS.md "bound all buffers").
 */

import type {
  ActivityEvent,
  Cost,
  InvocationStatus,
  InvocationSummary,
  PlanEntry,
  ToolDiff,
} from "./types.js";
import { isTerminalType } from "./types.js";

const MAX_ASSISTANT_CHARS = 20_000;
const MAX_PLAN_ENTRIES = 100;
const MAX_TOOLS = 50;
const MAX_PERMISSIONS = 20;
const MAX_ERRORS = 20;
const MAX_FILES = 20;
const MAX_ACTIVITY_CHARS = 300;

export interface ToolModel {
  readonly toolCallId: string;
  title: string;
  kind: string;
  status: string;
  path?: string;
  diff?: ToolDiff;
  error?: string;
}

export interface PermissionModel {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: string;
  state: "waiting" | "approved" | "rejected" | "timed_out";
}

export interface UsageModel {
  readonly contextUsed: number;
  readonly contextSize: number;
  readonly cost: Cost | null;
}

export interface InvocationModel {
  readonly invocationId: string;
  readonly opencodeSessionID: string;
  status: InvocationStatus;
  readonly startedAt: number;
  lastSeq: number;
  closed: boolean;
  agentName?: string;
  agentVersion?: string;
  acpSessionId?: string;
  cwd?: string;
  activity: string;
  reasoningActive: boolean;
  assistant: string;
  finalText?: string;
  stopReason?: string;
  exitCode?: number | null;
  exitSignal?: string | null;
  plan: PlanEntry[];
  tools: ToolModel[];
  permissions: PermissionModel[];
  usage?: UsageModel;
  errors: string[];
  files: string[];
  historyExpired: boolean;
  updatedAt: number;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

/**
 * Assistant deltas arrive as many small chunks while only the last
 * MAX_ASSISTANT_CHARS characters can ever be rendered (view.ts). Rebuilding
 * `clip(assistant + delta, MAX)` per chunk copied up to 40k characters per
 * event; the buffer keeps the raw deltas and materializes the capped string
 * once per read, so an append costs O(delta) and every reader still observes
 * exactly the same capped string as before.
 */
interface AssistantBuffer {
  chunks: string[];
  /** Index of the first live chunk; dropped chunks are overwritten to free them. */
  head: number;
  /** Joined length of the live chunks, so trimming never re-measures them. */
  length: number;
  /** Materialized capped string, or null when a chunk was appended since. */
  cached: string | null;
}

/** Small deltas merge into the previous chunk, so the ring stays ~cap/64 entries. */
const MAX_ASSISTANT_CHUNK = 64;

const ASSISTANT_BUFFERS = new WeakMap<InvocationModel, AssistantBuffer>();

function defineAccessor(buffer: AssistantBuffer, model: InvocationModel): void {
  ASSISTANT_BUFFERS.set(model, buffer);
  Object.defineProperty(model, "assistant", {
    enumerable: true,
    configurable: true,
    get: () => materializeAssistant(model),
    set: (value: string) => {
      buffer.chunks = value.length === 0 ? [] : [value];
      buffer.head = 0;
      buffer.length = value.length;
      buffer.cached = value;
    },
  });
}

function assistantBuffer(model: InvocationModel): AssistantBuffer {
  const existing = ASSISTANT_BUFFERS.get(model);
  if (existing !== undefined) return existing;
  // A model built outside createInvocationModel keeps its current string as the
  // initial chunk. The descriptor is read instead of the property so an
  // accessor can never re-enter this function.
  const descriptor = Object.getOwnPropertyDescriptor(model, "assistant");
  const text = typeof descriptor?.value === "string" ? descriptor.value : "";
  const buffer: AssistantBuffer = {
    chunks: text.length === 0 ? [] : [text],
    head: 0,
    length: text.length,
    cached: text,
  };
  defineAccessor(buffer, model);
  return buffer;
}

function materializeAssistant(model: InvocationModel): string {
  const buffer = assistantBuffer(model);
  if (buffer.cached !== null) return buffer.cached;
  const joined = buffer.chunks.slice(buffer.head).join("");
  const capped = clip(joined, MAX_ASSISTANT_CHARS);
  buffer.cached = capped;
  return capped;
}

function appendAssistant(model: InvocationModel, delta: string): void {
  if (delta.length === 0) return;
  const buffer = assistantBuffer(model);
  const lastIndex = buffer.chunks.length - 1;
  const last = buffer.chunks[lastIndex];
  if (
    last !== undefined &&
    last.length < MAX_ASSISTANT_CHUNK &&
    delta.length < MAX_ASSISTANT_CHUNK
  ) {
    buffer.chunks[lastIndex] = `${last}${delta}`;
  } else {
    buffer.chunks.push(delta);
  }
  buffer.length += delta.length;
  buffer.cached = null;
  // Keep one chunk past the cap: the live tail must still hold the last
  // MAX_ASSISTANT_CHARS characters of the stream.
  while (buffer.chunks.length - buffer.head > 1) {
    const oldest = buffer.chunks[buffer.head];
    if (oldest === undefined || buffer.length - oldest.length < MAX_ASSISTANT_CHARS) break;
    buffer.length -= oldest.length;
    buffer.chunks[buffer.head] = "";
    buffer.head += 1;
  }
  // Reclaim the dropped prefix once it dominates the array, so the backing
  // array never grows past the live window by more than the compaction slack.
  if (buffer.head > 64) {
    buffer.chunks = buffer.chunks.slice(buffer.head);
    buffer.head = 0;
  }
}

function clipActivity(text: string): string {
  return text.length <= MAX_ACTIVITY_CHARS
    ? text
    : `${text.slice(0, MAX_ACTIVITY_CHARS - 3)}...`;
}

export function createInvocationModel(summary: InvocationSummary): InvocationModel {
  const model: InvocationModel = {
    invocationId: summary.invocationId,
    opencodeSessionID: summary.opencodeSessionID,
    status: summary.status,
    startedAt: summary.startedAt,
    // Applied-seq starts at zero: summary.lastSeq describes the server store,
    // while this counter tracks what this client has actually rendered.
    lastSeq: 0,
    closed: summary.closed,
    activity: "",
    reasoningActive: false,
    assistant: "",
    plan: [],
    tools: [],
    permissions: [],
    errors: [],
    files: [],
    historyExpired: false,
    updatedAt: summary.startedAt,
  };
  // Installs the chunked assistant buffer behind a lazy `assistant` accessor.
  assistantBuffer(model);
  return model;
}

function findTool(model: InvocationModel, toolCallId: string): ToolModel | undefined {
  return model.tools.find((tool) => tool.toolCallId === toolCallId);
}

function upsertTool(model: InvocationModel, event: ActivityEvent): ToolModel | undefined {
  const toolCallId = event.toolCallId;
  if (toolCallId === undefined) return undefined;
  const existing = findTool(model, toolCallId);
  if (existing !== undefined) {
    if (event.title !== undefined) existing.title = event.title;
    if (event.kind !== undefined) existing.kind = event.kind;
    if (event.status !== undefined) existing.status = event.status;
    if (event.path !== undefined) existing.path = event.path;
    if (event.diff !== undefined) existing.diff = event.diff;
    if (event.message !== undefined) existing.error = event.message;
    recordFiles(model, existing.diff);
    return existing;
  }
  const tool: ToolModel = {
    toolCallId,
    title: event.title ?? "tool",
    kind: event.kind ?? "",
    status: event.status ?? "pending",
    ...(event.path === undefined ? {} : { path: event.path }),
    ...(event.diff === undefined ? {} : { diff: event.diff }),
    ...(event.message === undefined ? {} : { error: event.message }),
  };
  model.tools.push(tool);
  if (model.tools.length > MAX_TOOLS) model.tools.splice(0, model.tools.length - MAX_TOOLS);
  recordFiles(model, tool.diff);
  return tool;
}

function recordFiles(model: InvocationModel, diff: ToolDiff | undefined): void {
  if (diff === undefined) return;
  if (diff.added + diff.removed <= 0) return;
  if (model.files.includes(diff.path)) return;
  model.files.push(diff.path);
  if (model.files.length > MAX_FILES) model.files.splice(0, model.files.length - MAX_FILES);
}

function upsertPermission(model: InvocationModel, event: ActivityEvent): void {
  const requestId = event.requestId;
  if (requestId === undefined) return;
  const state =
    event.type === "permission_requested"
      ? "waiting"
      : event.type === "permission_approved"
        ? "approved"
        : event.type === "permission_rejected"
          ? "rejected"
          : "timed_out";
  const existing = model.permissions.find((perm) => perm.requestId === requestId);
  if (existing !== undefined) {
    existing.state = state;
    return;
  }
  model.permissions.push({
    requestId,
    toolCallId: event.toolCallId ?? "",
    title: event.title ?? "permission",
    kind: event.kind ?? "",
    state,
  });
  if (model.permissions.length > MAX_PERMISSIONS) {
    model.permissions.splice(0, model.permissions.length - MAX_PERMISSIONS);
  }
}

function describe(event: ActivityEvent): string {
  switch (event.type) {
    case "invocation_started":
      return "Starting Vibe";
    case "process_started":
      return "Vibe process started";
    case "acp_initialized":
      return `ACP initialized${describeAgent(event)}`;
    case "session_created":
      return "Session ready";
    case "prompt_submitted":
      return "Prompt submitted";
    case "assistant_chunk":
      return "Streaming response";
    case "assistant_completed":
      return "Response complete";
    case "reasoning_activity":
      return event.active === true ? "Reasoning" : "Reasoning complete";
    case "plan_updated":
      return "Plan updated";
    case "tool_started":
      return `Tool: ${event.title ?? "running"}`;
    case "tool_updated":
      return `Tool: ${event.title ?? event.status ?? "running"}`;
    case "tool_completed":
      return "Tool completed";
    case "tool_failed":
      return event.message === undefined ? "Tool failed" : `Tool failed: ${event.message}`;
    case "permission_requested":
      return `Waiting for permission: ${event.title ?? "request"}`;
    case "permission_approved":
      return `Permission approved: ${event.title ?? "request"}`;
    case "permission_rejected":
      return `Permission rejected: ${event.title ?? "request"}`;
    case "permission_timed_out":
      return `Permission timed out: ${event.title ?? "request"}`;
    case "usage_updated":
      return "Usage updated";
    case "retrying":
      return `Retrying${event.attempt === undefined ? "" : ` (attempt ${event.attempt})`}`;
    case "warning":
      return event.message === undefined ? "Warning" : `Warning: ${event.message}`;
    case "error":
      return event.message === undefined ? "Error" : `Error: ${event.message}`;
    case "completed":
      return `Completed${event.stopReason === undefined ? "" : ` (${event.stopReason})`}`;
    case "cancelled":
      return "Cancelled";
    case "failed":
      return event.message === undefined ? "Failed" : `Failed: ${event.message}`;
    case "process_exited":
      return `Process exited${event.code === undefined || event.code === null ? "" : ` (code ${event.code})`}`;
  }
}

function describeAgent(event: ActivityEvent): string {
  const name = event.agentName;
  const version = event.agentVersion;
  if (name === undefined && version === undefined) return "";
  return ` (${[name, version].filter((part) => part !== undefined).join(" ")})`;
}

/**
 * Applies one event. Callers guarantee ascending `seq` per invocation and
 * de-duplicate before calling, so this function only mutates the model.
 */
export function applyEvent(model: InvocationModel, event: ActivityEvent): void {
  if (event.seq > model.lastSeq) model.lastSeq = event.seq;
  model.updatedAt = event.at;
  model.activity = clipActivity(describe(event));

  switch (event.type) {
    case "invocation_started":
      model.status = "running";
      break;
    case "acp_initialized":
      if (event.agentName !== undefined) model.agentName = event.agentName;
      if (event.agentVersion !== undefined) model.agentVersion = event.agentVersion;
      break;
    case "session_created":
      if (event.sessionId !== undefined) model.acpSessionId = event.sessionId;
      if (event.cwd !== undefined) model.cwd = event.cwd;
      break;
    case "assistant_chunk":
      if (event.delta !== undefined) {
        appendAssistant(model, event.delta);
      }
      break;
    case "assistant_completed":
      if (event.text !== undefined) {
        model.assistant = clip(event.text, MAX_ASSISTANT_CHARS);
        model.finalText = clip(event.text, MAX_ASSISTANT_CHARS);
      }
      break;
    case "reasoning_activity":
      // Only the boolean is rendered; reasoning text has no field in the schema.
      model.reasoningActive = event.active === true;
      break;
    case "plan_updated":
      if (event.entries !== undefined) {
        model.plan = event.entries.slice(-MAX_PLAN_ENTRIES).map((entry) => ({ ...entry }));
      }
      break;
    case "tool_started":
    case "tool_updated":
      upsertTool(model, event);
      break;
    case "tool_completed": {
      const tool = upsertTool(model, event);
      if (tool !== undefined) tool.status = "completed";
      break;
    }
    case "tool_failed": {
      const tool = upsertTool(model, event);
      if (tool !== undefined) tool.status = "failed";
      break;
    }
    case "permission_requested":
    case "permission_approved":
    case "permission_rejected":
    case "permission_timed_out":
      upsertPermission(model, event);
      break;
    case "usage_updated":
      if (event.contextUsed !== undefined && event.contextSize !== undefined) {
        model.usage = {
          contextUsed: event.contextUsed,
          contextSize: event.contextSize,
          cost: event.cost ?? null,
        };
      }
      break;
    case "error":
      if (event.message !== undefined) {
        model.errors.push(event.message);
        if (model.errors.length > MAX_ERRORS) {
          model.errors.splice(0, model.errors.length - MAX_ERRORS);
        }
      }
      break;
    case "failed":
      model.status = "failed";
      if (event.message !== undefined) {
        model.errors.push(event.message);
        if (model.errors.length > MAX_ERRORS) {
          model.errors.splice(0, model.errors.length - MAX_ERRORS);
        }
      }
      break;
    case "cancelled":
      model.status = "cancelled";
      break;
    case "completed":
      model.status = "completed";
      if (event.stopReason !== undefined) model.stopReason = event.stopReason;
      break;
    case "process_exited":
      if (event.code !== undefined) model.exitCode = event.code;
      if (event.signal !== undefined) model.exitSignal = event.signal;
      if (model.status === "running" || model.status === "cancelling") {
        model.status = "exited";
      }
      break;
    case "process_started":
    case "prompt_submitted":
    case "retrying":
    case "warning":
      break;
  }

  if (isTerminalType(event.type)) model.closed = true;
}
