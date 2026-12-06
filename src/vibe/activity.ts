/**
 * Normalized activity events for the reusable ACP core (plan
 * 20261125-vibe-live-activity, architecture.md rev 2 sections 5 and 9, from
 * research/acp-mapping.md).
 *
 * This is sanitize layer 1: every payload string is ANSI/OSC/CSI stripped,
 * control characters removed, secret-redacted and capped here, before any
 * consumer sees it. Thought content never reaches the output:
 * `agent_thought_chunk` maps to a text-less `reasoning_activity` marker and its
 * content block is never read (DoD 16, GLOBAL).
 *
 * Imports are core/logging/acp/state only; tests/unit/vibe-imports.test.ts is
 * the sole import-direction enforcement and requires no tui/cli reachability.
 */

import type { CapabilityLedger, SessionUpdateEvent } from "../acp/index.js";
import type { Logger, Redactor } from "../core/logging.js";
import { SecretRedactor } from "../logging/index.js";
import type { PermissionManagerEvent } from "../permissions/index.js";
import { countChangedLines } from "../state/index.js";

/** Locked payload caps (architecture.md rev 2 section 5). */
export const ACTIVITY_CAPS = {
  /** assistant delta, assistant text, error/warning message. */
  text: 4000,
  /** diff oldText + newText combined. */
  diff: 20_000,
  /** tool title, agent/tool kind strings. */
  title: 200,
  /** failure/warning/error messages. */
  message: 1000,
  /** plan entries per update. */
  planEntries: 100,
  /** characters per plan entry content. */
  planEntryChars: 500,
  /**
   * ACP session id (agent-provided, so it is untrusted text). Equal to the
   * layer-2 cap, so the second sanitize pass stays a no-op.
   */
  sessionId: 256,
} as const;

/** Upper bound on tool content items inspected per update (bounded work). */
const MAX_TOOL_CONTENT_ITEMS = 100;
/** Upper bound on tracked pending permissions (resolved lookup is bounded). */
const MAX_TRACKED_PERMISSIONS = 64;

export interface ActivityEventBase {
  readonly invocationId: string;
  /** Milliseconds since the epoch. */
  readonly at: number;
  /** ACP session id, where the source has one. */
  readonly sessionId?: string;
}

export interface ActivityPlanEntry {
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly priority: "low" | "medium" | "high";
}

export interface ActivityToolDiff {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly added: number;
  readonly removed: number;
}

export interface ActivityCost {
  readonly amount: number;
  readonly currency: string;
}

export type LifecycleActivityEvent =
  | (ActivityEventBase & { readonly type: "invocation_started" })
  | (ActivityEventBase & { readonly type: "process_started"; readonly pid: number })
  | (ActivityEventBase & {
      readonly type: "acp_initialized";
      readonly protocolVersion: number;
      readonly agentName: string;
      readonly agentVersion: string;
    })
  | (ActivityEventBase & {
      readonly type: "session_created";
      readonly sessionId: string;
      readonly cwd: string;
    })
  | (ActivityEventBase & { readonly type: "prompt_submitted" })
  | (ActivityEventBase & { readonly type: "completed"; readonly stopReason: string })
  | (ActivityEventBase & { readonly type: "cancelled" })
  | (ActivityEventBase & { readonly type: "failed"; readonly message: string })
  | (ActivityEventBase & {
      readonly type: "process_exited";
      readonly code: number | null;
      readonly signal: string | null;
      readonly intentional: boolean;
    });

export type AssistantActivityEvent =
  | (ActivityEventBase & { readonly type: "assistant_chunk"; readonly delta: string })
  | (ActivityEventBase & { readonly type: "assistant_completed"; readonly text: string })
  // No text field exists, by construction: thought content has no path here.
  | (ActivityEventBase & { readonly type: "reasoning_activity"; readonly active: boolean })
  | (ActivityEventBase & {
      readonly type: "plan_updated";
      readonly entries: readonly ActivityPlanEntry[];
    });

export type ToolActivityEvent =
  | (ActivityEventBase & {
      readonly type: "tool_started";
      readonly toolCallId: string;
      readonly title: string;
      readonly kind: string;
      readonly status: string;
    })
  | (ActivityEventBase & {
      readonly type: "tool_updated";
      readonly toolCallId: string;
      readonly status?: string;
      readonly title?: string;
      readonly kind?: string;
      readonly path?: string;
      readonly diff?: ActivityToolDiff;
    })
  | (ActivityEventBase & { readonly type: "tool_completed"; readonly toolCallId: string })
  | (ActivityEventBase & {
      readonly type: "tool_failed";
      readonly toolCallId: string;
      readonly message?: string;
    });

interface PermissionActivityFields {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: string;
}

export type PermissionActivityEvent = ActivityEventBase &
  PermissionActivityFields & {
    readonly type:
      | "permission_requested"
      | "permission_approved"
      | "permission_rejected"
      | "permission_timed_out";
  };

export type UsageDiagActivityEvent =
  | (ActivityEventBase & {
      readonly type: "usage_updated";
      readonly contextUsed: number;
      readonly contextSize: number;
      readonly cost: ActivityCost | null;
    })
  // Reserved by the union; no v1 ACP path emits it today.
  | (ActivityEventBase & {
      readonly type: "retrying";
      readonly attempt: number;
      readonly message?: string;
    })
  | (ActivityEventBase & { readonly type: "warning"; readonly message: string })
  | (ActivityEventBase & { readonly type: "error"; readonly message: string });

/** The locked 25-type activity union (architecture.md rev 2 section 5). */
export type ActivityEvent =
  | LifecycleActivityEvent
  | AssistantActivityEvent
  | ToolActivityEvent
  | PermissionActivityEvent
  | UsageDiagActivityEvent;

export type ActivityEventType = ActivityEvent["type"];

const TRUNCATION_MARKER = "\n[truncated]";

/**
 * CSI, OSC (BEL or ESC-backslash terminated) and two-character escapes, plus
 * C0/C1 control characters. Copied from the plugin's result sanitizer so the
 * two layers strip the same sequences.
 */
const ANSI_PATTERN =
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** Caps `text` without splitting a surrogate pair at the cut point. */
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
  // A high surrogate at the cut would leave half of a pair behind.
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/**
 * Layer-1 sanitization: strip ANSI/OSC/CSI, normalize CRLF, remove control
 * characters, redact secret-shaped values, then cap surrogate-safely.
 */
export function sanitizeActivityText(
  text: string,
  maxChars: number,
  redactor?: Redactor,
): string {
  const stripped = text
    .replace(ANSI_PATTERN, "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_PATTERN, "");
  const redacted = redactor === undefined ? stripped : redactString(redactor, stripped);
  return truncateSurrogateSafe(redacted, maxChars);
}

function redactString(redactor: Redactor, value: string): string {
  const result = redactor.redact(value);
  return typeof result === "string" ? result : value;
}

/**
 * Cross-package marker for an event that already passed layer-1 sanitization
 * (plan 20261206-plugin-perf-fixes, S1).
 *
 * Attached in exactly one place, `ActivityEmitter.emit()`, and only as a
 * non-enumerable symbol property: object spread, `Object.assign` and
 * `JSON.stringify` all drop it, so a copy of an event is never trusted. Layer 2
 * (`opencode-plugin/src/activity/sanitize.ts`) rebuilds the wire event from its
 * declared fields and never copies symbol keys, so the marker cannot reach the
 * RPC broadcast. Plugin-synthesized terminal events (`session.ts terminalEvent`)
 * are built outside this module and never carry it, so they always take the full
 * layer-2 path. The key string is duplicated there by contract, not imported.
 */
export const LAYER1_SANITIZED_KEY = "opencode-acp-client.activity.layer1-sanitized";

const LAYER1_SANITIZED = Symbol.for(LAYER1_SANITIZED_KEY);
/**
 * The marker's value is a distinct registry symbol, not `true`, so a payload
 * that merely carries `Symbol.for(LAYER1_SANITIZED_KEY)` (an injected fake
 * marker, or an accidental look-alike) is not trusted by layer 2.
 */
const LAYER1_TOKEN = Symbol.for(`${LAYER1_SANITIZED_KEY}.token`);

/** Tags one event as layer-1 sanitized (non-enumerable, never on the wire). */
function markLayer1Sanitized(event: ActivityEvent): ActivityEvent {
  Object.defineProperty(event, LAYER1_SANITIZED, {
    value: LAYER1_TOKEN,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return event;
}

export interface ActivityEmitterOptions {
  readonly invocationId: string;
  readonly onActivity?: (event: ActivityEvent) => void;
  /** Defaults to a fresh `SecretRedactor` (patterns plus env-derived secrets). */
  readonly redactor?: Redactor;
  readonly now?: () => number;
  readonly logger?: Logger;
}

/**
 * Stateful mapper from the facade's lifecycle points and the ACP session
 * update stream to the normalized activity union.
 *
 * Post-terminal behavior (compensates the documented facade gap, d18b70b):
 * once a turn settles (completed/cancelled/failed) or the process exits, all
 * further session updates are dropped, so late agent notifications cannot
 * reopen a closed invocation. `promptSubmitted()` and `sessionCreated()` clear
 * that flag for the next turn. The state store's own turn-closed gate stays
 * authoritative and untouched.
 */
export class ActivityEmitter {
  readonly invocationId: string;

  private readonly sink: ((event: ActivityEvent) => void) | undefined;
  private readonly logger: Logger | undefined;
  private readonly redactor: Redactor;
  private readonly clock: () => number;
  private readonly pendingPermissions = new Map<string, PendingPermissionSummary>();
  private assistantParts: string[] = [];
  private assistantChars = 0;
  private reasoningActive = false;
  private turnActive = false;
  private terminal = false;
  private exited = false;
  private sessionId: string | null = null;

  constructor(options: ActivityEmitterOptions) {
    this.invocationId = options.invocationId;
    this.sink = options.onActivity;
    this.logger = options.logger;
    this.redactor = options.redactor ?? new SecretRedactor();
    this.clock = options.now ?? (() => Date.now());
  }

  /** True once the current turn or the process is closed. */
  get isTerminal(): boolean {
    return this.terminal;
  }

  /** True between promptSubmitted() and a terminal event. */
  get isTurnActive(): boolean {
    return this.turnActive;
  }

  invocationStarted(): void {
    this.emit({ ...this.base(), type: "invocation_started" });
  }

  processStarted(pid: number): void {
    this.emit({ ...this.base(), type: "process_started", pid });
  }

  acpInitialized(ledger: CapabilityLedger): void {
    this.emit({
      ...this.base(),
      type: "acp_initialized",
      protocolVersion: ledger.protocolVersion,
      agentName: sanitizeActivityText(ledger.agentInfo.name, ACTIVITY_CAPS.title, this.redactor),
      agentVersion: sanitizeActivityText(
        ledger.agentInfo.version,
        ACTIVITY_CAPS.title,
        this.redactor,
      ),
    });
  }

  sessionCreated(handle: { readonly sessionId: string; readonly cwd: string }): void {
    // The id is agent-provided, so it is untrusted text like everything else.
    const sessionId = sanitizeActivityText(
      handle.sessionId,
      ACTIVITY_CAPS.sessionId,
      this.redactor,
    );
    this.sessionId = sessionId;
    this.terminal = false;
    this.turnActive = false;
    this.emit({
      ...this.base(),
      type: "session_created",
      sessionId,
      cwd: sanitizeActivityText(handle.cwd, ACTIVITY_CAPS.message, this.redactor),
    });
  }

  /** Opens a turn and clears the post-terminal drop flag. */
  promptSubmitted(): void {
    this.terminal = false;
    this.turnActive = true;
    this.assistantParts = [];
    this.assistantChars = 0;
    this.reasoningActive = false;
    this.emit({ ...this.base(), type: "prompt_submitted" });
  }

  /**
   * Cancellation requested: closes the turn immediately so trailing agent
   * notifications (fake-agent `late-updates`) are dropped, not mapped.
   */
  cancelTurn(): void {
    if (this.terminal || !this.turnActive) return;
    this.flushReasoning();
    this.terminal = true;
    this.turnActive = false;
    this.emit({ ...this.base(), type: "cancelled" });
  }

  /**
   * A prompt settled: flush the final text (never lost) and the reasoning
   * indicator, then the terminal event. `stopReason: "cancelled"` maps to
   * `cancelled`; every other reason maps to `completed`.
   */
  settleCompleted(stopReason: string): void {
    if (this.terminal) return;
    const cancelled = stopReason === "cancelled";
    if (!cancelled) this.flushAssistant();
    this.flushReasoning();
    this.terminal = true;
    this.turnActive = false;
    if (cancelled) {
      this.emit({ ...this.base(), type: "cancelled" });
      return;
    }
    this.emit({
      ...this.base(),
      type: "completed",
      stopReason: sanitizeActivityText(stopReason, ACTIVITY_CAPS.title, this.redactor),
    });
  }

  fail(message: string): void {
    if (this.terminal) return;
    this.flushReasoning();
    this.terminal = true;
    this.turnActive = false;
    this.emit({
      ...this.base(),
      type: "failed",
      message: sanitizeActivityText(message, ACTIVITY_CAPS.message, this.redactor),
    });
  }

  processExited(info: {
    readonly code: number | null;
    readonly signal: string | null;
    readonly intentional: boolean;
  }): void {
    if (this.exited) return;
    this.exited = true;
    this.terminal = true;
    this.turnActive = false;
    this.emit({
      ...this.base(),
      type: "process_exited",
      code: info.code,
      signal:
        info.signal === null
          ? null
          : sanitizeActivityText(info.signal, ACTIVITY_CAPS.title, this.redactor),
      intentional: info.intentional,
    });
  }

  /** Permission manager stream -> informational activity events. */
  permissionEvent(event: PermissionManagerEvent): void {
    if (this.terminal) return;
    if (event.type === "request") {
      const request = event.request;
      const summary: PendingPermissionSummary = {
        sessionId: sanitizeActivityText(
          request.sessionId,
          ACTIVITY_CAPS.sessionId,
          this.redactor,
        ),
        toolCallId: sanitizeActivityText(
          request.toolCall.toolCallId,
          ACTIVITY_CAPS.title,
          this.redactor,
        ),
        title: sanitizeActivityText(request.toolCall.title, ACTIVITY_CAPS.title, this.redactor),
        kind: sanitizeActivityText(request.toolCall.kind, ACTIVITY_CAPS.title, this.redactor),
      };
      // The raw request id stays the lookup key; only the emitted copy is cleaned.
      this.rememberPermission(request.id, summary);
      this.emit({
        ...this.base(),
        sessionId: summary.sessionId,
        type: "permission_requested",
        requestId: sanitizeActivityText(request.id, ACTIVITY_CAPS.title, this.redactor),
        toolCallId: summary.toolCallId,
        title: summary.title,
        kind: summary.kind,
      });
      return;
    }
    if (event.type === "timeout") {
      const summary = this.pendingPermissions.get(event.requestId);
      if (summary === undefined) return;
      // The subsequent resolved/denied event for the same request is skipped.
      this.pendingPermissions.delete(event.requestId);
      this.emitPermissionOutcome("permission_timed_out", event.requestId, summary);
      return;
    }
    const summary = this.pendingPermissions.get(event.requestId);
    if (summary === undefined) return;
    this.pendingPermissions.delete(event.requestId);
    if (event.outcome.kind === "selected") {
      this.emitPermissionOutcome("permission_approved", event.requestId, summary);
      return;
    }
    this.emitPermissionOutcome(
      event.outcome.kind === "timeout" ? "permission_timed_out" : "permission_rejected",
      event.requestId,
      summary,
    );
  }

  /** TOTAL SessionUpdate mapping (research/acp-mapping.md section 2). */
  mapSessionUpdate(event: SessionUpdateEvent): void {
    if (this.terminal) return;
    const update = asRecord(event.update);
    if (update === null) return;
    const rawTag = update["sessionUpdate"];
    if (typeof rawTag !== "string" || rawTag.length === 0) return;
    const tag = rawTag as SessionUpdateTag;
    const sessionId = sanitizeActivityText(
      event.sessionId,
      ACTIVITY_CAPS.sessionId,
      this.redactor,
    );

    switch (tag) {
      case "user_message_chunk":
        // Echo of our own prompt; not activity.
        return;
      case "agent_message_chunk": {
        const text = textContent(update);
        if (text === null || text.length === 0) return;
        const delta = sanitizeActivityText(text, ACTIVITY_CAPS.text, this.redactor);
        this.appendAssistant(delta);
        this.emit({ ...this.base(), sessionId, type: "assistant_chunk", delta });
        return;
      }
      case "agent_thought_chunk":
        // DoD 16: the content block is never read here. Only the marker goes out.
        if (this.reasoningActive) return;
        this.reasoningActive = true;
        this.emit({ ...this.base(), sessionId, type: "reasoning_activity", active: true });
        return;
      case "tool_call": {
        const toolCallId = sanitizeActivityText(
          readString(update, "toolCallId") ?? "",
          ACTIVITY_CAPS.title,
          this.redactor,
        );
        const title = sanitizeActivityText(
          readString(update, "title") ?? "Tool call",
          ACTIVITY_CAPS.title,
          this.redactor,
        );
        const kind = sanitizeActivityText(
          mapToolKind(readString(update, "kind")),
          ACTIVITY_CAPS.title,
          this.redactor,
        );
        this.emit({
          ...this.base(),
          sessionId,
          type: "tool_started",
          toolCallId,
          title,
          kind,
          status: mapToolStatus(readString(update, "status")),
        });
        return;
      }
      case "tool_call_update":
        this.mapToolUpdate(update, sessionId);
        return;
      case "plan": {
        const entries = buildPlanEntries(update["entries"], this.redactor);
        if (entries === null) return;
        this.emit({ ...this.base(), sessionId, type: "plan_updated", entries });
        return;
      }
      case "plan_update": {
        const plan = asRecord(update["plan"]);
        if (plan === null || plan["type"] !== "items") {
          // markdown plans carry no structured entries (reducer.ts:745-761).
          return;
        }
        const entries = buildPlanEntries(plan["entries"], this.redactor);
        if (entries === null) return;
        this.emit({ ...this.base(), sessionId, type: "plan_updated", entries });
        return;
      }
      case "plan_removed":
        this.emit({ ...this.base(), sessionId, type: "plan_updated", entries: [] });
        return;
      case "available_commands_update":
      case "current_mode_update":
      case "config_option_update":
      case "session_info_update":
        return;
      case "usage_update": {
        const contextUsed = readNumber(update, "used");
        const contextSize = readNumber(update, "size");
        if (contextUsed === null || contextSize === null) return;
        this.emit({
          ...this.base(),
          sessionId,
          type: "usage_updated",
          contextUsed,
          contextSize,
          cost: readCost(update["cost"], this.redactor),
        });
        return;
      }
      case "notice": {
        const message = noticeMessage(update, this.redactor);
        if (message === null) return;
        const severity = readString(update, "severity");
        if (severity === "error") {
          this.emit({ ...this.base(), sessionId, type: "error", message });
        } else if (severity === "warning") {
          this.emit({ ...this.base(), sessionId, type: "warning", message });
        }
        return;
      }
      case "compaction_update": {
        const status = readString(update, "status");
        if (status === "failed") {
          const detail = readString(update, "error") ?? "Context compaction: failed";
          this.emit({
            ...this.base(),
            sessionId,
            type: "error",
            message: sanitizeActivityText(detail, ACTIVITY_CAPS.message, this.redactor),
          });
        } else if (status === "cancelled") {
          this.emit({
            ...this.base(),
            sessionId,
            type: "warning",
            message: "Context compaction: cancelled",
          });
        }
        return;
      }
      case "compaction_summary_chunk":
      case "subagent_update":
      case "session_message":
      case "session_message_chunk":
        return;
      default: {
        // Compile-time exhaustiveness: a new SDK variant fails here until it is
        // mapped or explicitly ignored; an unknown runtime tag lands here too.
        const _exhaustive: never = tag;
        void _exhaustive;
        return;
      }
    }
  }

  private mapToolUpdate(update: Record<string, unknown>, sessionId: string): void {
    const toolCallId = sanitizeActivityText(
      readString(update, "toolCallId") ?? "",
      ACTIVITY_CAPS.title,
      this.redactor,
    );
    const title = readString(update, "title");
    const kind = readString(update, "kind");
    const rawStatus = readString(update, "status");
    const status = rawStatus === null ? undefined : mapToolStatus(rawStatus);
    const content = parseToolContent(update["content"], this.redactor);
    const locationPath = firstLocationPath(update["locations"], this.redactor);

    const shared: ActivityEventBase & {
      sessionId: string;
      type: "tool_updated";
      toolCallId: string;
      status?: string;
      title?: string;
      kind?: string;
      path?: string;
      diff?: ActivityToolDiff;
    } = { ...this.base(), sessionId, type: "tool_updated", toolCallId };
    if (status !== undefined) shared.status = status;
    if (title !== null) shared.title = sanitizeActivityText(title, ACTIVITY_CAPS.title, this.redactor);
    if (kind !== null) shared.kind = sanitizeActivityText(mapToolKind(kind), ACTIVITY_CAPS.title, this.redactor);

    if (content.diffs.length > 0) {
      // The union carries one diff per tool_updated event; several content
      // diffs become several updates so nothing is lost.
      for (const diff of content.diffs) {
        this.emit({ ...shared, path: diff.path, diff });
      }
    } else if (locationPath !== null) {
      this.emit({ ...shared, path: locationPath });
    } else if (
      status !== undefined &&
      status !== "completed" &&
      status !== "failed"
    ) {
      // A non-terminal status transition is its own update.
      this.emit(shared);
    } else if (title !== null || kind !== null) {
      this.emit(shared);
    }

    if (status === "completed") {
      this.emit({ ...this.base(), sessionId, type: "tool_completed", toolCallId });
      return;
    }
    if (status === "failed") {
      const message =
        content.text.length > 0
          ? content.text
          : excerpt(update["rawOutput"]);
      const failure: ActivityEventBase & {
        sessionId: string;
        type: "tool_failed";
        toolCallId: string;
        message?: string;
      } = { ...this.base(), sessionId, type: "tool_failed", toolCallId };
      if (message !== null && message.length > 0) {
        failure.message = sanitizeActivityText(
          message,
          ACTIVITY_CAPS.message,
          this.redactor,
        );
      }
      this.emit(failure);
    }
  }

  private appendAssistant(delta: string): void {
    if (this.assistantChars >= ACTIVITY_CAPS.text) return;
    const room = ACTIVITY_CAPS.text - this.assistantChars;
    const part = delta.length <= room ? delta : truncateSurrogateSafe(delta, room);
    this.assistantParts.push(part);
    this.assistantChars += part.length;
  }

  private flushAssistant(): void {
    const parts = this.assistantParts;
    this.assistantParts = [];
    this.assistantChars = 0;
    if (parts.length === 0) return;
    // Every part was sanitized on its own, so a secret split across two chunks
    // ("sk-" + "abcdefgh12") is only visible in the join. Re-sanitizing the
    // joined text keeps what the pre-plan layer-2 full pass redacted (P07
    // finding F1); the layer-2 cap-only fast path trusts layer-1 output.
    const text = sanitizeActivityText(parts.join(""), ACTIVITY_CAPS.text, this.redactor);
    this.emit({
      ...this.base(),
      ...(this.sessionId === null ? {} : { sessionId: this.sessionId }),
      type: "assistant_completed",
      text,
    });
  }

  private flushReasoning(): void {
    if (!this.reasoningActive) return;
    this.reasoningActive = false;
    this.emit({
      ...this.base(),
      ...(this.sessionId === null ? {} : { sessionId: this.sessionId }),
      type: "reasoning_activity",
      active: false,
    });
  }

  private rememberPermission(requestId: string, summary: PendingPermissionSummary): void {
    this.pendingPermissions.set(requestId, summary);
    while (this.pendingPermissions.size > MAX_TRACKED_PERMISSIONS) {
      const oldest = this.pendingPermissions.keys().next().value;
      if (oldest === undefined) return;
      this.pendingPermissions.delete(oldest);
    }
  }

  private emitPermissionOutcome(
    type: "permission_approved" | "permission_rejected" | "permission_timed_out",
    requestId: string,
    summary: PendingPermissionSummary,
  ): void {
    this.emit({
      ...this.base(),
      sessionId: summary.sessionId,
      type,
      requestId: sanitizeActivityText(requestId, ACTIVITY_CAPS.title, this.redactor),
      toolCallId: summary.toolCallId,
      title: summary.title,
      kind: summary.kind,
    });
  }

  private base(): ActivityEventBase {
    return {
      invocationId: this.invocationId,
      at: this.clock(),
      ...(this.sessionId === null ? {} : { sessionId: this.sessionId }),
    };
  }

  private emit(event: ActivityEvent): void {
    const sink = this.sink;
    if (sink === undefined) return;
    try {
      sink(markLayer1Sanitized(event));
    } catch (error) {
      // A broken consumer must never break the prompt or the mapping.
      this.logger?.error("onActivity handler failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

interface PendingPermissionSummary {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: string;
}

type SessionUpdateTag = SessionUpdateEvent["update"]["sessionUpdate"];

const TOOL_KINDS: ReadonlySet<string> = new Set([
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

function mapToolKind(value: string | null): string {
  return value !== null && TOOL_KINDS.has(value) ? value : "other";
}

const TOOL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "in_progress",
  "completed",
  "failed",
]);

function mapToolStatus(value: string | null): string {
  return value !== null && TOOL_STATUSES.has(value) ? value : "pending";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function readNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Text of a ContentChunk, or null for a non-text (ignored) block. */
function textContent(update: Record<string, unknown>): string | null {
  const content = asRecord(update["content"]);
  if (content === null || content["type"] !== "text") return null;
  return readString(content, "text");
}

function noticeMessage(
  update: Record<string, unknown>,
  redactor: Redactor,
): string | null {
  const title = readString(update, "title");
  if (title === null) return null;
  const description = readString(update, "description");
  const message = description === null || description.length === 0
    ? title
    : `${title}: ${description}`;
  return sanitizeActivityText(message, ACTIVITY_CAPS.message, redactor);
}

function readCost(value: unknown, redactor: Redactor): ActivityCost | null {
  const record = asRecord(value);
  if (record === null) return null;
  const amount = readNumber(record, "amount");
  const currency = readString(record, "currency");
  if (amount === null || currency === null) return null;
  return {
    amount,
    currency: sanitizeActivityText(currency, ACTIVITY_CAPS.title, redactor),
  };
}

function buildPlanEntries(
  value: unknown,
  redactor: Redactor,
): readonly ActivityPlanEntry[] | null {
  if (!Array.isArray(value)) return null;
  const limit = Math.min(value.length, ACTIVITY_CAPS.planEntries);
  const entries: ActivityPlanEntry[] = [];
  for (let index = 0; index < limit; index += 1) {
    const record = asRecord(value[index]);
    if (record === null) continue;
    const rawStatus = readString(record, "status");
    const rawPriority = readString(record, "priority");
    entries.push({
      content: sanitizeActivityText(
        readString(record, "content") ?? "",
        ACTIVITY_CAPS.planEntryChars,
        redactor,
      ),
      status:
        rawStatus === "in_progress" || rawStatus === "completed"
          ? rawStatus
          : "pending",
      priority:
        rawPriority === "low" || rawPriority === "high" ? rawPriority : "medium",
    });
  }
  return entries;
}

interface ParsedToolContent {
  readonly diffs: readonly ActivityToolDiff[];
  readonly text: string;
}

function parseToolContent(value: unknown, redactor: Redactor): ParsedToolContent {
  if (!Array.isArray(value)) return { diffs: [], text: "" };
  const diffs: ActivityToolDiff[] = [];
  const textParts: string[] = [];
  const limit = Math.min(value.length, MAX_TOOL_CONTENT_ITEMS);
  for (let index = 0; index < limit; index += 1) {
    const record = asRecord(value[index]);
    if (record === null) continue;
    const type = readString(record, "type");
    if (type === "diff") {
      const path = readString(record, "path");
      const newText = readString(record, "newText");
      if (path === null || newText === null) continue;
      diffs.push(
        buildDiff(path, readString(record, "oldText"), newText, redactor),
      );
    } else if (type === "content") {
      const block = asRecord(record["content"]);
      if (block === null || block["type"] !== "text") continue;
      const text = readString(block, "text");
      if (text !== null && text.length > 0) textParts.push(text);
    }
    // terminal and session content items carry nothing displayable here.
  }
  return { diffs, text: textParts.join("\n") };
}

function buildDiff(
  path: string,
  oldText: string | null,
  newText: string,
  redactor: Redactor,
): ActivityToolDiff {
  // Counts describe the agent's diff, not the sanitized copy, but they are
  // taken over the capped sides: an edit tool re-sends a cumulative diff on
  // every update, so Myers over the raw pair would be unbounded work. Both
  // sides use the same cap as the rendered text, and an unchanged pair is
  // confirmed equal (length, hash, exact) before any line counting runs.
  const counts = countChangedLines(
    oldText === null ? null : truncateSurrogateSafe(oldText, ACTIVITY_CAPS.diff),
    truncateSurrogateSafe(newText, ACTIVITY_CAPS.diff),
  );
  const cleanOld =
    oldText === null
      ? null
      : sanitizeActivityText(oldText, ACTIVITY_CAPS.diff, redactor);
  let cleanNew = sanitizeActivityText(newText, ACTIVITY_CAPS.diff, redactor);
  if (cleanOld !== null) {
    const room = ACTIVITY_CAPS.diff - cleanOld.length;
    if (cleanNew.length > room) cleanNew = truncateSurrogateSafe(cleanNew, Math.max(0, room));
  }
  return {
    path: sanitizeActivityText(path, ACTIVITY_CAPS.message, redactor),
    oldText: cleanOld,
    newText: cleanNew,
    added: counts.added,
    removed: counts.removed,
  };
}

function firstLocationPath(value: unknown, redactor: Redactor): string | null {
  if (!Array.isArray(value)) return null;
  const first = asRecord(value[0]);
  if (first === null) return null;
  const path = readString(first, "path");
  return path === null ? null : sanitizeActivityText(path, ACTIVITY_CAPS.message, redactor);
}

/** Bounded excerpt of a raw tool output value for tool_failed. */
function excerpt(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}
