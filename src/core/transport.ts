/**
 * ACP transport abstraction (docs/architecture.md 7.2).
 *
 * The concrete transport (src/acp/stream.ts) adapts the SDK ndJsonStream over
 * the child process pipes. This interface is what the rest of the app sees, so
 * nothing above it knows about stdio, JSON-RPC framing or the SDK.
 *
 * UI-independent by construction: src/core never imports src/cli.
 */

import type { Unsubscribe } from "./types.js";

export interface AcpRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /**
   * Inactivity timeout for long-lived requests (session/prompt): the timer
   * resets whenever a session/update (or a reverse request carrying the
   * session id) arrives for `idleSessionId`, and only fires after
   * `idleTimeoutMs` of complete silence. When set, it replaces the fixed
   * `timeoutMs` race for this request.
   */
  readonly idleTimeoutMs?: number;
  /** Session whose activity resets the idle timer. Required with `idleTimeoutMs`. */
  readonly idleSessionId?: string;
}

export interface IncomingRequest {
  readonly method: string;
  readonly params: unknown;
}

export interface IncomingNotification {
  readonly method: string;
  readonly params: unknown;
}

export type RequestHandler = (request: IncomingRequest) => Promise<unknown>;

export type NotificationHandler = (notification: IncomingNotification) => void;

export interface AcpTransportCloseOptions {
  readonly reason: string;
  /** Bounded window for in-flight writes before the stream is torn down. */
  readonly flushMs?: number;
}

export interface AcpTransport {
  /** Client -> agent request. Rejects with AppError/ConnectionClosedError. */
  sendRequest<Result = unknown>(
    method: string,
    params: unknown,
    options?: AcpRequestOptions,
  ): Promise<Result>;

  /** Client -> agent notification; never awaited by the protocol. */
  sendNotify(method: string, params: unknown): void;

  /** Registers an agent -> client request handler; "*" is the raw fallback. */
  onRequest(method: string | "*", handler: RequestHandler): Unsubscribe;

  /** Registers an agent -> client notification handler; "*" is the raw fallback. */
  onNotification(method: string | "*", handler: NotificationHandler): Unsubscribe;

  close(options?: AcpTransportCloseOptions): Promise<void>;

  readonly closed: boolean;
}
