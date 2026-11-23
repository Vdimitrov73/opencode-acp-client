/**
 * Reverse-request registry: agent -> client methods mapped to handlers
 * (docs/architecture.md 7.2, 9.1; docs/acp-compatibility.md 3).
 *
 * Every registered handler returns a typed result or throws a `RequestError`.
 * An unregistered method is never ignored: an unanswered reverse request
 * deadlocks the agent, so the registry answers `-32601`.
 */

import { RequestError } from "@agentclientprotocol/sdk";
import type { Logger } from "../core/logging.js";

export type ReverseRequestHandler = (params: unknown) => unknown | Promise<unknown>;

export class ReverseRequestRegistry {
  private readonly handlers = new Map<string, ReverseRequestHandler>();

  constructor(private readonly logger?: Logger) {}

  register<Params, Result>(
    method: string,
    handler: (params: Params) => Result | Promise<Result>,
  ): void {
    this.handlers.set(method, handler as ReverseRequestHandler);
  }

  has(method: string): boolean {
    return this.handlers.has(method);
  }

  methods(): readonly string[] {
    return [...this.handlers.keys()];
  }

  async dispatch<Result>(method: string, params: unknown): Promise<Result> {
    const handler = this.handlers.get(method);
    if (handler === undefined) {
      this.logger?.warn("unhandled agent request", { method });
      throw RequestError.methodNotFound(method);
    }
    return (await handler(params)) as Result;
  }
}
