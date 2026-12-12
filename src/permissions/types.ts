/**
 * Permission manager domain types (docs/architecture.md 7.7).
 *
 * The manager is UI-agnostic: a renderer (or any other consumer) subscribes to
 * its event stream, reads the queued requests and answers them with an
 * agent-owned option id. Nothing here imports src/cli.
 */

import type { Logger } from "../core/logging.js";
import type { PendingPermission, PermissionOutcome } from "../core/permissions.js";

/**
 * Policy for non-dangerous requests only. Dangerous requests always wait for an
 * explicit `answer()` from the interactive listener, whatever the mode says.
 */
export type PermissionDefaultMode = "ask" | "allow" | "reject";

export interface PermissionPolicy {
  /**
   * `ask` waits for the listener, `allow` auto-selects the least-privileged
   * allow option and `reject` answers cancelled. Never applied to dangerous
   * requests: those wait for an explicit answer or the timeout (deny).
   */
  readonly defaultMode: PermissionDefaultMode;
}

export type PermissionCancelReason = "session-cancel" | "shutdown" | "connection-lost";

/**
 * Event stream shape. `resolved` carries the outcome in addition to the id so
 * a UI can render the final decision without a second lookup.
 */
export type PermissionManagerEvent =
  | { readonly type: "request"; readonly request: PendingPermission }
  | { readonly type: "resolved"; readonly requestId: string; readonly outcome: PermissionOutcome }
  | { readonly type: "timeout"; readonly requestId: string };

export type PermissionManagerListener = (event: PermissionManagerEvent) => void;

/**
 * The slice of `AcpClient` used to install the reverse handler. `AcpClient`
 * satisfies it structurally, so tests can substitute a recording host.
 */
export interface PermissionHandlerHost {
  registerRequestHandler<Params, Result>(
    method: string,
    handler: (params: Params) => Result | Promise<Result>,
  ): void;
}

export interface PermissionManagerOptions {
  readonly policy?: Partial<PermissionPolicy>;
  /** Milliseconds an unanswered request may stay queued; expiry is a deny. */
  readonly timeoutMs?: number;
  readonly logger?: Logger;
}
