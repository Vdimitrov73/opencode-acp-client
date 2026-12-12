/**
 * Session manager domain types (component 4, docs/architecture.md 7.3).
 *
 * The two error subclasses reuse the core codes so no call site needs string
 * matching: AuthError is an auth-required failure (the fix is the official Vibe
 * CLI setup, never a credential we collect) and SessionError is a rejected
 * session request (-32602 / unknown session).
 */

import { AppError, AuthRequiredError, ProtocolError } from "../core/index.js";
import type { AppErrorOptions } from "../core/errors.js";
import type {
  ConfigOption,
  SessionId,
  SessionMode,
  SessionSummary,
  StopReason,
  Usage,
} from "../core/index.js";

/** Workspace-trust status the agent reported for this session, when it did. */
export type WorkspaceTrust = "trusted" | "session" | "untrusted";

export interface SessionHandle {
  readonly sessionId: SessionId;
  /** Absolute, realpath-resolved project directory sent as session/new cwd. */
  readonly cwd: string;
  readonly createdAt: number;
  readonly modes: readonly SessionMode[] | null;
  readonly configOptions: readonly ConfigOption[] | null;
  /**
   * `_meta.workspace_trust.status` from the session/new or session/load
   * answer, validated to the three ACP words; absent when the agent did not
   * report a usable one. Only "trusted" proves the agent loaded the
   * directory's own instruction files itself.
   */
  readonly workspaceTrust?: WorkspaceTrust;
  /** True for a session adopted through session/load. */
  readonly resumed: boolean;
}

/**
 * One ACP prompt content block. Text blocks carry the rendered prompt;
 * image blocks carry Base64 payloads for runtimes that advertised
 * `promptCapabilities.image`. Consumers validate type/size/counts before
 * building these (the manager only bounds the block count).
 */
export type PromptBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

/** One stdio MCP server declaration for session/new|load|fork (ACP shape). */
export interface McpServerEntry {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
}

export interface PromptResult {
  readonly stopReason: StopReason;
  readonly usage?: Usage;
  readonly durationMs: number;
}

export interface SessionListPage {
  readonly sessions: readonly SessionSummary[];
  readonly nextCursor: string | null;
}

export interface SessionListOptions {
  readonly cwd?: string;
  readonly cursor?: string;
}

/** Auth failure surfaced with the official setup instruction. */
export class AuthError extends AuthRequiredError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super(message, options);
  }
}

/** A session request the agent rejected (invalid params / unknown session). */
export class SessionError extends ProtocolError {
  constructor(message: string, options: Omit<AppErrorOptions, "exitCode"> = {}) {
    super(message, options);
  }
}

/** A second prompt was submitted while the previous turn is still streaming. */
export class PromptInFlightError extends AppError {
  constructor(message: string) {
    super({ code: "internal", message });
  }
}
