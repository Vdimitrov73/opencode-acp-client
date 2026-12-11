/**
 * Project foundation: shared primitive types for opencode-acp-client.
 *
 * This module is pure types plus trivial brand constructors. It owns no I/O and
 * must never import from any other src/ module except other core/ modules.
 *
 * Task T07, plan 20261123-opencode-acp-client (locked by docs/architecture.md).
 */

export type Unsubscribe = () => void;

declare const sessionIdBrand: unique symbol;
declare const toolCallIdBrand: unique symbol;

/** ACP session id. Never minted locally: it always comes from the agent. */
export type SessionId = string & { readonly [sessionIdBrand]: "SessionId" };

/** ACP tool call id. Owned by the agent, stable across tool_call updates. */
export type ToolCallId = string & { readonly [toolCallIdBrand]: "ToolCallId" };

export function toSessionId(value: string): SessionId {
  return value as SessionId;
}

export function toToolCallId(value: string): ToolCallId {
  return value as ToolCallId;
}

/** ACP v1 stop reasons. Only end_turn is silent in the UI. */
export type StopReason =
  | "end_turn"
  | "cancelled"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal";

/**
 * ACP v1 tool kinds. "other" is the documented catch-all; unknown agent values
 * are preserved verbatim where the wire type is an open string.
 */
export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

/**
 * Tool call status. "cancelled" is client-side only: the reducer marks
 * unfinished calls cancelled after session/cancel.
 */
export type ToolCallStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled";

export interface ToolCallLocation {
  readonly path: string;
  readonly line: number | null;
}

export interface AgentInfo {
  readonly name: string;
  readonly version: string;
  readonly title?: string;
}

export interface AuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens?: number;
}

export interface SessionMode {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

/** Boolean config options are gated on an advertised client capability. */
export type ConfigOptionValue = string | boolean;

/** One selectable value of a `select` config option (bounded choice list). */
export interface ConfigOptionChoice {
  readonly value: string;
  readonly name: string;
  /**
   * Reasoning levels this choice carries in `_meta.thinking_levels`, when
   * the agent advertises them (Vibe attaches them to each model choice so
   * a client can show a model's levels before switching to it). Non-string
   * or over-long entries are dropped at mapping time.
   */
  readonly thinkingLevels?: readonly string[];
}

export interface ConfigOption {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly value: ConfigOptionValue;
  /**
   * ACP option category when the agent advertises one (e.g. "thought_level"
   * for the reasoning-effort selector, whose id is historical). Consumers
   * resolve such options by category, never by guessing the id.
   */
  readonly category?: string;
  /** Advertised choices for `select` options; absent for other types. */
  readonly options?: readonly ConfigOptionChoice[];
}

export interface SessionSummary {
  readonly sessionId: SessionId;
  readonly cwd: string;
  readonly title: string | null;
  readonly updatedAt: number | null;
}

export interface AvailableCommand {
  readonly name: string;
  readonly description: string;
  readonly input: string | null;
}
