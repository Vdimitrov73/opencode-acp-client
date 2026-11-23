/**
 * Permission classification (docs/architecture.md 7.7; docs/acp-compatibility.md
 * 1.3).
 *
 * Option ids are agent-owned. Vibe sends `allow_once`, `allow_always`,
 * `allow_always_permanent`, `reject_once`, and the path-scoped variants
 * `allow_session_exact`, `allow_session_directory_recursive`,
 * `allow_permanent_exact`, `allow_permanent_directory_recursive`, so
 * classification is prefix-based, never an exact-id list.
 *
 * Dangerous means "must be answered interactively": shell/terminal execution,
 * filesystem mutation, or any option that would grant a session-wide or
 * permanent scope. Raw input (commands, paths) is deliberately NOT inspected:
 * it is agent-authored descriptive data and a classification that trusts it
 * could be talked out of a prompt.
 */

import type { PermissionOption, PermissionRequest } from "../core/permissions.js";

export type PermissionOptionClass =
  | "allow"
  | "allow_session"
  | "allow_permanent"
  | "reject"
  | "other";

/** Tool kinds that mutate state or execute commands on the user's machine. */
export const DANGEROUS_TOOL_KINDS: ReadonlySet<string> = new Set([
  "execute",
  "edit",
  "write",
  "delete",
  "move",
]);

/** Classifies an agent option id by prefix (case-insensitive). */
export function classifyOption(optionId: string): PermissionOptionClass {
  const id = optionId.trim().toLowerCase();
  if (id === "") return "other";
  if (id.startsWith("allow_permanent") || id.startsWith("allow_always_permanent")) {
    return "allow_permanent";
  }
  if (id.startsWith("allow_session") || id.startsWith("allow_always")) {
    return "allow_session";
  }
  if (id.startsWith("allow")) return "allow";
  if (id.startsWith("reject") || id.startsWith("deny")) return "reject";
  return "other";
}

/**
 * True when selecting this option would outlive the current action. The
 * agent-provided `kind` is a second witness so an unrecognized vendor id
 * cannot smuggle a session grant past the id classifier.
 */
export function isDangerousPermissionOption(
  option: Pick<PermissionOption, "optionId" | "kind">,
): boolean {
  const optionClass = classifyOption(option.optionId);
  if (optionClass === "allow_permanent" || optionClass === "allow_session") return true;
  return option.kind === "allow_always";
}

/** True when the request must never be auto-approved. */
export function isDangerousRequest(
  request: Pick<PermissionRequest, "toolCall" | "options">,
): boolean {
  const kind = request.toolCall.kind.trim().toLowerCase();
  if (DANGEROUS_TOOL_KINDS.has(kind)) return true;
  return request.options.some((option) => isDangerousPermissionOption(option));
}

/**
 * Least-privileged allow option for an automatic answer, or null when the
 * request offers no single-use allow. Session and permanent grants are never
 * returned.
 */
export function pickAutoAllowOption(options: readonly PermissionOption[]): string | null {
  for (const option of options) {
    if (classifyOption(option.optionId) !== "allow") continue;
    if (option.kind === "allow_always") continue;
    return option.optionId;
  }
  return null;
}
