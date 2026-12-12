/**
 * ACP `session/request_permission` -> OpenCode `ctx.permission.assert` bridge
 * for provider-backed calls. Same locked rules as the delegate plugin's
 * bridge (the former delegate plugin): `save: []` on every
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
  /** Session working directory for relative path normalization (F4). */
  readonly cwd?: string;
}

/**
 * Tool-name mapping (F4): the action OpenCode evaluates, and the raw
 * input field carrying its resource. A known tool whose field is missing
 * or non-string is refused (never downgraded to the prose title).
 */
const NAME_ACTIONS: Readonly<Record<string, { readonly action: string; readonly field: string; readonly path?: boolean }>> = {
  write_file: { action: "edit", field: "filePath", path: true },
  edit: { action: "edit", field: "filePath", path: true },
  bash: { action: "shell", field: "command" },
  git_bash: { action: "shell", field: "command" },
  powershell: { action: "shell", field: "command" },
  "process.start": { action: "shell", field: "command" },
  grep: { action: "grep", field: "pattern" },
  web_fetch: { action: "webfetch", field: "url" },
  web_search: { action: "websearch", field: "query" },
  read_file: { action: "read", field: "filePath", path: true },
};

function normalizePathResource(value: string, cwd: string | undefined): string {
  const slashed = value.replace(/\\/g, "/");
  if (cwd === undefined) return slashed;
  const base = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const prefix = `${base}/`;
  if (slashed === base) return ".";
  if (slashed.startsWith(prefix)) return slashed.slice(prefix.length);
  return slashed;
}

function fieldResource(request: PendingPermission, field: string): string | null {
  const raw = request.toolCall.rawInput;
  if (typeof raw !== "object" || raw === null) return null;
  const value = (raw as Record<string, unknown>)[field];
  return typeof value === "string" && value.length > 0 ? value : null;
}

const ALLOW: { readonly kind: "allow_once" } = { kind: "allow_once" };
const DENY: { readonly kind: "deny" } = { kind: "deny" };

/**
 * The mapping table (F4): known tool names map first (write_file/edit ->
 * edit[filePath], bash family -> shell[command], grep/web_fetch/web_search/
 * read_file likewise) with the resource extracted from the raw input
 * field; a known tool missing its field is refused. Unknown names fall
 * back to the kind table (read/edit family/execute) with the title as
 * resource. Resources are data, never parsed as instructions.
 */
export function mapPermissionRequest(
  request: PendingPermission,
  cwd?: string,
): { readonly action: string; readonly resources: readonly [string] } | null {
  const name = request.toolCall.name?.trim() ?? "";
  const byName = NAME_ACTIONS[name];
  if (byName !== undefined) {
    const resource = fieldResource(request, byName.field);
    if (resource === null) return null;
    return {
      action: byName.action,
      resources: [byName.path === true ? normalizePathResource(resource, cwd) : resource],
    };
  }
  const kind = request.toolCall.kind.trim().toLowerCase();
  const title = request.toolCall.title.trim();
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
    const mapping = mapPermissionRequest(request, options.context.cwd);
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
