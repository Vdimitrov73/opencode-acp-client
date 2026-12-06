/**
 * Sanitize layer 2 (plan 20261125-vibe-live-activity, architecture.md rev 2
 * sections 5-6 and research/security-testing.md section 1.2).
 *
 * Layer 1 runs inside the ACP core (`src/vibe/activity.ts`) and layer 2 runs
 * here, at store append, immediately before the payload enters the ring and the
 * RPC wire. The pipeline is deliberately re-implemented rather than imported
 * from the core: if the core ever regressed, a stored or emitted event would
 * still be stripped, redacted and capped. Only the redaction rules are shared
 * through the facade (`opencode-acp-client/vibe`), because secret patterns must
 * not diverge between layers.
 *
 * Every string is ANSI/OSC/CSI stripped, CRLF-normalized, control-character
 * cleaned, redacted and capped with an explicit marker, never mid-surrogate.
 * The rebuild-from-scratch construction also drops unknown properties, so the
 * store cannot hold a field the wire schema does not declare.
 */

import type { ActivityEvent } from "opencode-acp-client/vibe";
import {
  DEFAULT_REDACTION_PATTERNS,
  REDACTED,
  SecretRedactor,
} from "opencode-acp-client/vibe";

export { DEFAULT_REDACTION_PATTERNS, REDACTED, SecretRedactor };

/** The subset of the core `Redactor` contract this module needs. */
export interface ActivityRedactor {
  redact(value: unknown): unknown;
}

/** Locked layer-2 caps (character counts, architecture.md rev 2 section 5). */
export const LAYER2_CAPS = {
  /** assistant delta, assistant text. */
  text: 4_000,
  /** diff oldText + newText combined. */
  diff: 20_000,
  /** tool title, kind, permission title/kind, stopReason, cost currency. */
  title: 200,
  /** failure/warning/error/retrying messages. */
  message: 1_000,
  /** path fields. */
  path: 1_000,
  /** plan entries per update. */
  planEntries: 100,
  /** characters per plan entry content. */
  planEntryChars: 500,
  /** invocationId and opencodeSessionID. */
  identifier: 128,
  /** ACP session id (agent-provided, so it is untrusted text). */
  sessionId: 256,
} as const;

const TRUNCATION_MARKER = "\n[truncated]";

/** CSI, OSC (BEL or ESC-backslash terminated) and two-character escapes. */
const ANSI_SEQUENCE =
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;
/** C0/C1 control characters, excluding tab/newline/carriage-return handling. */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

let defaultRedactor: ActivityRedactor | null = null;

/**
 * One shared redactor for the process. `SecretRedactor` collects the literal
 * values of sensitive-looking environment variables in memory only (never
 * written anywhere); patterns come from the core so both layers agree.
 */
function sharedRedactor(): ActivityRedactor {
  const current = defaultRedactor;
  if (current !== null) return current;
  const created: ActivityRedactor = new SecretRedactor(
    process.env,
    DEFAULT_REDACTION_PATTERNS,
  );
  defaultRedactor = created;
  return created;
}

/** Caps text without splitting a surrogate pair at the cut point. */
export function truncateSurrogateSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_MARKER.length) {
    return text.slice(0, safeEnd(text, maxChars));
  }
  const end = safeEnd(text, maxChars - TRUNCATION_MARKER.length);
  return `${text.slice(0, end)}${TRUNCATION_MARKER}`;
}

function safeEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  const code = text.charCodeAt(end - 1);
  // Dropping the high half keeps the output valid UTF-16.
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** Strip, normalize, redact, then cap one string field. */
export function sanitizeActivityText(
  text: string,
  maxChars: number,
  redactor: ActivityRedactor = sharedRedactor(),
): string {
  const stripped = text
    .replace(ANSI_SEQUENCE, "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_CHARACTER, "");
  const redacted = redactor.redact(stripped);
  const clean = typeof redacted === "string" ? redacted : stripped;
  return truncateSurrogateSafe(clean, maxChars);
}

export interface SanitizeOptions {
  /** Defaults to the shared `SecretRedactor` (patterns + env-derived secrets). */
  readonly redactor?: ActivityRedactor;
}

/**
 * Layer-1 trust marker (plan 20261206-plugin-perf-fixes, S1).
 *
 * `src/vibe/activity.ts` attaches this symbol, non-enumerably, in its single
 * `emit()` path, after it stripped, redacted and capped every declared string
 * field. The key string is the cross-package contract (the facade does not
 * export the symbol through `opencode-acp-client/vibe`). Nothing on this side
 * sets it: `store.append` never adds it and the plugin-synthesized terminal
 * events (`session.ts terminalEvent`) never carry it, so those always take the
 * full path. It cannot arrive through JSON input (symbols are not
 * serializable), it is dropped by spread/assign, and the wire event is rebuilt
 * field by field, so it can never reach the RPC broadcast.
 */
const LAYER1_SANITIZED = Symbol.for("opencode-acp-client.activity.layer1-sanitized");
/**
 * The marker's value is a distinct registry symbol, not `true`: an event that
 * merely carries `Symbol.for(...)` with an invented value (an injected fake
 * marker) is not trusted, so it still gets the full pass.
 */
const LAYER1_TOKEN = Symbol.for("opencode-acp-client.activity.layer1-sanitized.token");

/** True when the event came out of the layer-1 emitter of this process. */
export function isLayer1Sanitized(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  return (event as Record<symbol, unknown>)[LAYER1_SANITIZED] === LAYER1_TOKEN;
}

/**
 * Caps only: layer 1 already stripped, redacted and capped these strings with
 * the same default rules and caps at least as large as `LAYER2_CAPS`, so the
 * only work left is the rebuild itself. Equivalence with the full path over the
 * adversarial corpus is pinned by tests/unit/sanitize.test.ts.
 */
function capOnlyText(value: string, maxChars: number): string {
  return truncateSurrogateSafe(value, maxChars);
}

/**
 * Rebuild one activity event from only its declared fields, sanitizing every
 * string and normalizing every enum/number. The result is what the store keeps
 * and what the wire carries.
 */
export function sanitizeActivityEvent(
  event: ActivityEvent,
  options: SanitizeOptions = {},
): ActivityEvent {
  const custom = options.redactor;
  // A caller-supplied redactor may carry extra rules, so it always gets the
  // full pass; only the facade's default-rules output is trusted as final.
  if (custom === undefined && isLayer1Sanitized(event)) {
    return rebuildActivityEvent(event, capOnlyText);
  }
  const redactor = custom ?? sharedRedactor();
  return rebuildActivityEvent(event, (value: string, maxChars: number): string =>
    sanitizeActivityText(value, maxChars, redactor),
  );
}

/**
 * The single rebuild used by both paths: the wire event is constructed field by
 * field from the declared union, never from a spread of the input, so an
 * unknown property (or a trust marker) cannot be carried over.
 */
function rebuildActivityEvent(event: ActivityEvent, text: TextSanitizer): ActivityEvent {
  const base = {
    invocationId: text(event.invocationId, LAYER2_CAPS.identifier),
    at: Number.isFinite(event.at) ? event.at : 0,
    ...(event.sessionId === undefined
      ? {}
      : { sessionId: text(event.sessionId, LAYER2_CAPS.sessionId) }),
  };

  switch (event.type) {
    case "invocation_started":
      return { ...base, type: event.type };
    case "process_started":
      return { ...base, type: event.type, pid: positiveInteger(event.pid) };
    case "acp_initialized":
      return {
        ...base,
        type: event.type,
        protocolVersion: positiveInteger(event.protocolVersion),
        agentName: text(event.agentName, LAYER2_CAPS.title),
        agentVersion: text(event.agentVersion, LAYER2_CAPS.title),
      };
    case "session_created":
      return {
        ...base,
        type: event.type,
        sessionId: text(event.sessionId, LAYER2_CAPS.sessionId),
        cwd: text(event.cwd, LAYER2_CAPS.path),
      };
    case "prompt_submitted":
      return { ...base, type: event.type };
    case "completed":
      return {
        ...base,
        type: event.type,
        stopReason: text(event.stopReason, LAYER2_CAPS.title),
      };
    case "cancelled":
      return { ...base, type: event.type };
    case "failed":
      return {
        ...base,
        type: event.type,
        message: text(event.message, LAYER2_CAPS.message),
      };
    case "process_exited":
      return {
        ...base,
        type: event.type,
        code: event.code === null ? null : integerOrNull(event.code),
        signal:
          event.signal === null ? null : text(event.signal, LAYER2_CAPS.title),
        intentional: event.intentional === true,
      };
    case "assistant_chunk":
      return {
        ...base,
        type: event.type,
        delta: text(event.delta, LAYER2_CAPS.text),
      };
    case "assistant_completed":
      return {
        ...base,
        type: event.type,
        text: text(event.text, LAYER2_CAPS.text),
      };
    case "reasoning_activity":
      // Only the boolean exists; any other property was already dropped.
      return { ...base, type: event.type, active: event.active === true };
    case "plan_updated":
      return {
        ...base,
        type: event.type,
        entries: event.entries
          .slice(0, LAYER2_CAPS.planEntries)
          .map((entry) => ({
            content: text(entry.content, LAYER2_CAPS.planEntryChars),
            status: mapEntryStatus(entry.status),
            priority: mapEntryPriority(entry.priority),
          })),
      };
    case "tool_started":
      return {
        ...base,
        type: event.type,
        toolCallId: text(event.toolCallId, LAYER2_CAPS.title),
        title: text(event.title, LAYER2_CAPS.title),
        kind: text(event.kind, LAYER2_CAPS.title),
        status: mapToolStatus(event.status),
      };
    case "tool_updated": {
      const updated: ActivityEvent & { type: "tool_updated" } = {
        ...base,
        type: event.type,
        toolCallId: text(event.toolCallId, LAYER2_CAPS.title),
        ...(event.status === undefined
          ? {}
          : { status: mapToolStatus(event.status) }),
        ...(event.title === undefined
          ? {}
          : { title: text(event.title, LAYER2_CAPS.title) }),
        ...(event.kind === undefined
          ? {}
          : { kind: text(event.kind, LAYER2_CAPS.title) }),
        ...(event.path === undefined
          ? {}
          : { path: text(event.path, LAYER2_CAPS.path) }),
        ...(event.diff === undefined
          ? {}
          : { diff: sanitizeDiff(event.diff, text) }),
      };
      return updated;
    }
    case "tool_completed":
      return {
        ...base,
        type: event.type,
        toolCallId: text(event.toolCallId, LAYER2_CAPS.title),
      };
    case "tool_failed":
      return {
        ...base,
        type: event.type,
        toolCallId: text(event.toolCallId, LAYER2_CAPS.title),
        ...(event.message === undefined
          ? {}
          : { message: text(event.message, LAYER2_CAPS.message) }),
      };
    case "permission_requested":
    case "permission_approved":
    case "permission_rejected":
    case "permission_timed_out":
      return {
        ...base,
        type: event.type,
        requestId: text(event.requestId, LAYER2_CAPS.title),
        toolCallId: text(event.toolCallId, LAYER2_CAPS.title),
        title: text(event.title, LAYER2_CAPS.title),
        kind: text(event.kind, LAYER2_CAPS.title),
      };
    case "usage_updated":
      return {
        ...base,
        type: event.type,
        contextUsed: nonNegativeNumber(event.contextUsed),
        contextSize: nonNegativeNumber(event.contextSize),
        cost:
          event.cost === null
            ? null
            : {
                amount: finiteNumber(event.cost.amount),
                currency: text(event.cost.currency, LAYER2_CAPS.title),
              },
      };
    case "retrying":
      return {
        ...base,
        type: event.type,
        attempt: positiveInteger(event.attempt),
        ...(event.message === undefined
          ? {}
          : { message: text(event.message, LAYER2_CAPS.message) }),
      };
    case "warning":
    case "error":
      return {
        ...base,
        type: event.type,
        message: text(event.message, LAYER2_CAPS.message),
      };
    default: {
      // A new activity type must be sanitized before it can be stored.
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

type TextSanitizer = (value: string, maxChars: number) => string;
type ToolDiff = NonNullable<
  Extract<ActivityEvent, { type: "tool_updated" }>["diff"]
>;

function sanitizeDiff(diff: ToolDiff, text: TextSanitizer): ToolDiff {
  const path = text(diff.path, LAYER2_CAPS.path);
  const oldText =
    diff.oldText === null ? null : text(diff.oldText, LAYER2_CAPS.diff);
  let newText = text(diff.newText, LAYER2_CAPS.diff);
  const room =
    oldText === null ? LAYER2_CAPS.diff : LAYER2_CAPS.diff - oldText.length;
  if (newText.length > room) {
    newText = truncateSurrogateSafe(newText, Math.max(0, room));
  }
  return {
    path,
    oldText,
    newText,
    added: nonNegativeInteger(diff.added),
    removed: nonNegativeInteger(diff.removed),
  };
}

function finiteNumber(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function nonNegativeNumber(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function nonNegativeInteger(value: number): number {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function positiveInteger(value: number): number {
  return Number.isInteger(value) && value >= 1 ? value : 1;
}

function integerOrNull(value: number): number | null {
  return Number.isInteger(value) ? value : null;
}

function mapEntryStatus(value: string): "pending" | "in_progress" | "completed" {
  return value === "in_progress" || value === "completed" ? value : "pending";
}

function mapEntryPriority(value: string): "low" | "medium" | "high" {
  return value === "low" || value === "high" ? value : "medium";
}

function mapToolStatus(
  value: string,
): "pending" | "in_progress" | "completed" | "failed" {
  return value === "in_progress" || value === "completed" || value === "failed"
    ? value
    : "pending";
}
