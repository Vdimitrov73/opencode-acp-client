/**
 * Capability negotiation types (docs/architecture.md 7.2).
 *
 * ClientCapabilitiesToAdvertise is a closed type on purpose: adding a field is
 * the only way to advertise a capability, and every field must be backed by a
 * registered reverse-request handler.
 */

import type { AgentInfo, AuthMethod } from "./types.js";

/** Agent features we gate on the initialize response, never on a version probe. */
export type AgentFeature =
  | "session.load"
  | "session.list"
  | "session.resume"
  | "session.fork"
  | "session.close"
  | "session.delete"
  | "session.additionalDirectories"
  | "session.systemPrompt"
  | "prompt.image"
  | "prompt.audio"
  | "prompt.embeddedContext"
  | "auth.logout";

/**
 * The exact capability set we advertise. `elicitation.form` stays absent until a
 * complete form renderer exists; `plan` is advertised only because the reducer
 * handles plan/plan_update/plan_removed.
 */
export interface ClientCapabilitiesToAdvertise {
  readonly fs: {
    readonly readTextFile: true;
    readonly writeTextFile: true;
  };
  readonly terminal: true;
  readonly plan?: Readonly<Record<string, never>>;
  readonly elicitation?: {
    readonly form: Readonly<Record<string, never>>;
  };
}

export interface CapabilityLedger {
  readonly protocolVersion: 1;
  readonly agentInfo: AgentInfo;
  readonly advertised: ClientCapabilitiesToAdvertise;
  readonly supported: ReadonlySet<AgentFeature>;
  readonly authMethods: readonly AuthMethod[];
  /** Raw initialize response, kept for diagnostics and the --check report. */
  readonly raw: unknown;
}
