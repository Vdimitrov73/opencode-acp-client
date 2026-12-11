/**
 * ACP `session/request_permission` -> OpenCode `ctx.permission.assert` bridge
 * for provider-backed calls. Same locked rules as the delegate plugin's
 * bridge (opencode-plugin/src/permission-bridge.ts): `save: []` on every
 * assert, the answer is capped at the request's own one-time option by the
 * facade, and an unmapped kind is denied without asserting.
 *
 * Unlike the delegate bridge there is no execution-cap clock to pause here;
 * the facade permission manager's own timeout bounds an unanswered assert,
 * and an abort settles pending requests as cancelled.
 */

import type { PendingPermission } from "opencode-acp-client/vibe";

/** The asserted subset of the plugin context (method syntax keeps branded ids assignable). */
export interface PermissionAssertSource {
  readonly permission: {
    assert(input: AssertInput): Promise<void>;
  };
}

export interface AssertInput {
  readonly sessionID: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: readonly string[];
  readonly save?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface BridgeContext {
  readonly sessionID: string;
  readonly agent?: string;
}

const ALLOW: { readonly kind: "allow_once" } = { kind: "allow_once" };
const DENY: { readonly kind: "deny" } = { kind: "deny" };

/**
 * The mapping table: `read` -> read, `edit`/`write`/`delete`/`move` -> edit,
 * `execute` -> shell; every other kind returns `null` (deny without asking).
 * The resource is the request's own title (falling back to the tool name);
 * it is passed through as data, never parsed as an instruction.
 */
export function mapPermissionRequest(
  request: PendingPermission,
): { readonly action: string; readonly resources: readonly [string] } | null {
  const kind = request.toolCall.kind.trim().toLowerCase();
  const title = request.toolCall.title.trim();
  const name = request.toolCall.name?.trim() ?? "";
  const resource = title.length > 0 ? title : name;
  if (resource.length === 0) return null;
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

export function createPermissionBridge(options: {
  readonly assert: (input: AssertInput) => Promise<void>;
  readonly context: BridgeContext;
  readonly signal: AbortSignal;
}): (request: PendingPermission) => Promise<{ kind: "allow_once" } | { kind: "deny" }> {
  return async (request) => {
    const mapping = mapPermissionRequest(request);
    if (mapping === null) return DENY;
    if (options.signal.aborted) return DENY;
    try {
      await options.assert({
        sessionID: options.context.sessionID,
        ...(options.context.agent === undefined ? {} : { agent: options.context.agent }),
        action: mapping.action,
        resources: [...mapping.resources],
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
      });
      return ALLOW;
    } catch {
      // OpenCode deny, abort or a broken assert: the facade answers cancelled.
      return DENY;
    }
  };
}
