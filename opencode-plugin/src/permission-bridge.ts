/**
 * ACP `session/request_permission` -> OpenCode `ctx.permission.assert` bridge
 * (architecture.md section 6; security-permissions.md sections 2-3 and 9-10).
 *
 * This is the ONLY path from a Vibe approval request to an OpenCode decision.
 * Three rules are load-bearing:
 *
 * - `save: []` on every assert, so no "always" reply can ever be persisted;
 * - the decision is capped at `{ kind: "allow_once" }`; the facade picks the
 *   request's own one-time option id (`classifyOption === "allow"` and
 *   `kind !== "allow_always"`), so a session/permanent grant is unreachable;
 * - an operation this table does not know is denied WITHOUT calling assert.
 *   `action` is a free-form string at runtime and OpenCode's base policy allows
 *   `*`, so an unknown ACP kind must fail closed inside the plugin: asking
 *   OpenCode would resolve under the default policy and grant it.
 *
 * The permission wait is a separate clock: callers pause the execution timer
 * between `onPending` and `onSettled`, so a user deciding for 300 s never burns
 * the execution budget (architecture.md section 8).
 */

import type { PendingPermission } from "opencode-acp-client/vibe";
import { nodeTimers, type Timers } from "./timers.js";

/** Locked default permission wait (src/permissions/manager.ts:41); unref'd. */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;

/**
 * `AssertInput.Encoded` of @opencode/plugin@2.4.1 (opencode-plugin-api.md (d)).
 * `action` is a plain `String` on the wire, not an enum.
 */
export interface AssertInput {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly source?: {
    readonly type: "tool";
    readonly messageID: string;
    readonly id: string;
  };
}

/** The asserted subset of the plugin context. Method syntax keeps branded ids assignable. */
export interface PermissionAssertSource {
  readonly permission: {
    assert(input: AssertInput): Promise<void>;
  };
}

/** The tool-call identity an assert is attributed to. */
export interface PermissionBridgeContext {
  readonly sessionID: string;
  readonly agent?: string;
  readonly messageID: string;
  readonly id: string;
}

/** A mapped assert; `null` from the mapping table means "deny, do not ask". */
export interface PermissionMapping {
  readonly action: string;
  readonly resources: readonly [string];
}

export type PermissionDecision =
  | { readonly kind: "allow_once" }
  | { readonly kind: "deny" };

export interface PermissionBridgeOptions {
  readonly assert: (input: AssertInput) => Promise<void>;
  readonly context: PermissionBridgeContext;
  /** Aborts the pending assert (context.signal, or the execution-timeout link). */
  readonly signal: AbortSignal;
  /** Defaults to 300_000; the timer is unref'd. */
  readonly timeoutMs?: number;
  readonly timers?: Timers;
  /** A mapped request is about to be asserted (pause the execution clock). */
  readonly onPending?: (request: PendingPermission) => void;
  /** The assert settled, timed out or aborted (re-arm the execution clock). */
  readonly onSettled?: (request: PendingPermission) => void;
}

const ALLOW: PermissionDecision = { kind: "allow_once" };
const DENY: PermissionDecision = { kind: "deny" };

/**
 * The locked mapping table. `read` -> read, `edit`/`write`/`delete`/`move` ->
 * edit, `execute` -> shell; every other kind (search/think/fetch/switch_mode/
 * other and anything new) returns `null`: deny without asserting.
 *
 * The resource is the request's own title (falling back to the tool name). The
 * ACP request carries no structured path, so the title IS the path/command
 * string the agent reported; it is passed through as data, never parsed as an
 * instruction.
 */
export function mapPermissionRequest(
  request: PendingPermission,
): PermissionMapping | null {
  const kind = request.toolCall.kind.trim().toLowerCase();
  const resource = resourceText(request);
  if (resource === null) return null;
  switch (kind) {
    case "read":
      return { action: "read", resources: [resource] };
    case "edit":
    case "write":
    case "delete":
    case "move":
      return { action: "edit", resources: [resource] };
    case "execute":
      return { action: "shell", resources: [resource] };
    default:
      return null;
  }
}

function resourceText(request: PendingPermission): string | null {
  const title = request.toolCall.title.trim();
  if (title.length > 0) return title;
  const name = request.toolCall.name?.trim() ?? "";
  return name.length > 0 ? name : null;
}

/** The assert payload; identical identity fields and `save: []` on every call. */
export function toAssertInput(
  request: PendingPermission,
  mapping: PermissionMapping,
  context: PermissionBridgeContext,
): AssertInput {
  return {
    sessionID: context.sessionID,
    ...(context.agent === undefined ? {} : { agent: context.agent }),
    action: mapping.action,
    resources: [...mapping.resources],
    // Nothing is ever persisted: even an OpenCode "always" reply cannot turn
    // into a saved approval for this action.
    save: [],
    metadata: {
      requestId: request.id,
      acpSessionId: request.sessionId,
      toolCallId: request.toolCall.toolCallId,
      tool: request.toolCall.name,
      title: request.toolCall.title,
      kind: request.toolCall.kind,
      dangerous: request.dangerous,
    },
    source: {
      type: "tool",
      messageID: context.messageID,
      id: context.id,
    },
  };
}

/**
 * Builds the facade `permissionHandler`. It resolves to `allow_once` only when
 * the assert resolves; a rejection (OpenCode deny/`Tool.Error`), the permission
 * timeout, an abort or an unmapped kind yields `deny`, which the facade answers
 * as `cancelled` on the wire.
 */
export function createPermissionBridge(
  options: PermissionBridgeOptions,
): (request: PendingPermission) => Promise<PermissionDecision> {
  const timers = options.timers ?? nodeTimers;
  const timeoutMs = positiveOr(options.timeoutMs, DEFAULT_PERMISSION_TIMEOUT_MS);

  return async (request) => {
    const mapping = mapPermissionRequest(request);
    if (mapping === null) return DENY;
    if (options.signal.aborted) return DENY;

    options.onPending?.(request);
    try {
      return await settle(options, mapping, timeoutMs, timers, request);
    } finally {
      options.onSettled?.(request);
    }
  };
}

function settle(
  options: PermissionBridgeOptions,
  mapping: PermissionMapping,
  timeoutMs: number,
  timers: Timers,
  request: PendingPermission,
): Promise<PermissionDecision> {
  const assert = options.assert;
  const input = toAssertInput(request, mapping, options.context);

  return new Promise<PermissionDecision>((resolve) => {
    let settled = false;
    let timer: unknown = null;
    const onAbort = (): void => {
      finish(DENY);
    };
    const finish = (decision: PermissionDecision): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) timers.clear(timer);
      options.signal.removeEventListener("abort", onAbort);
      resolve(decision);
    };

    options.signal.addEventListener("abort", onAbort, { once: true });
    // Unref'd: an unanswered approval never holds the host process open.
    timer = timers.set(onAbort, timeoutMs);

    let pending: Promise<void>;
    try {
      pending = assert(input);
    } catch {
      finish(DENY);
      return;
    }
    // Both handlers stay attached past a timeout/abort so a late rejection can
    // never become an unhandled rejection; `finish` is idempotent.
    pending.then(
      () => {
        finish(ALLOW);
      },
      () => {
        finish(DENY);
      },
    );
  });
}

function positiveOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}
