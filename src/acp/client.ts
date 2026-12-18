/**
 * ACP client (component 3): the SDK `client()` app over the agent's stdio
 * pipes, the initialize handshake, the capability ledger and the reverse
 * request router (docs/architecture.md 7.2, 9.1, 10).
 *
 * The client never writes to the child's stdout, never spawns a shell and never
 * reads credentials. `initialize` always requests protocol v1 with exactly the
 * capabilities that have a registered handler; an agent that answers with a
 * newer protocol version is disconnected instead of being forced forward.
 */

import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
  ClientCapabilities,
  ClientConnection,
  ClientContext,
  ClientNotificationContext,
  ClientRequestContext,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import type { AgentFeature } from "../core/capabilities.js";
import {
  AppError,
  AuthRequiredError,
  ConnectionClosedError,
  ElicitationRefusedConnectionEndedError,
  PromptIdleTimeoutError,
  ProtocolError,
  StartupTimeoutError,
} from "../core/errors.js";
import type { Logger } from "../core/logging.js";
import type { AcpRequestOptions } from "../core/transport.js";
import type { ExitInfo, Platform, ProcessHandle } from "../core/process.js";
import type { AgentInfo, AuthMethod, Unsubscribe } from "../core/types.js";
import { DEFAULT_STARTUP_TIMEOUT_MS } from "../core/config.js";
import { createFsMethods, type FsMethods } from "./fs.js";
import {
  buildRootSet,
  type RootSet,
} from "./path-guard.js";
import { ReverseRequestRegistry } from "./registry.js";
import { createTerminalHost, type TerminalHost } from "./terminal.js";

export const CLIENT_NAME = "vibe-acp-client";
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export { DEFAULT_STARTUP_TIMEOUT_MS };

export type AcpClientStatus =
  | "idle"
  | "starting"
  | "initializing"
  | "ready"
  | "closing"
  | "closed"
  | "failed";

export interface ClientInfo {
  readonly name: string;
  readonly version: string;
  readonly title?: string;
}

/** What we actually sent in `initialize`, kept for the header and --check. */
export interface CapabilityLedger {
  readonly protocolVersion: 1;
  readonly agentInfo: AgentInfo;
  readonly advertised: ClientCapabilities;
  readonly supported: ReadonlySet<AgentFeature>;
  readonly authMethods: readonly AuthMethod[];
  readonly raw: InitializeResponse;
}

export interface SessionUpdateEvent {
  readonly sessionId: string;
  readonly update: SessionUpdate;
  readonly raw: SessionNotification;
}

export interface UnknownNotificationEvent {
  readonly method: string;
  readonly params: unknown;
}

export interface DisconnectEvent {
  readonly intentional: boolean;
  readonly error: Error | null;
  readonly exit: ExitInfo | null;
}

export type PermissionRequestHandler = (
  params: RequestPermissionRequest,
) => RequestPermissionResponse | Promise<RequestPermissionResponse>;

export type ElicitationHandler = (
  params: CreateElicitationRequest,
) => CreateElicitationResponse | Promise<CreateElicitationResponse>;

export interface AcpClientHandlers {
  readonly fs?: FsMethods | false;
  readonly terminal?: TerminalHost | false;
  readonly requestPermission?: PermissionRequestHandler;
  readonly elicitationCreate?: ElicitationHandler;
}

export interface AcpClientOptions {
  readonly process: ProcessHandle;
  readonly clientInfo: ClientInfo;
  /**
   * Absolute project root. When set, fs and terminal handlers are built for
   * this jail unless `handlers.fs` / `handlers.terminal` override it.
   */
  readonly projectRoot?: string;
  readonly additionalRoots?: readonly string[];
  readonly handlers?: AcpClientHandlers;
  readonly logger?: Logger;
  readonly requestTimeoutMs?: number;
  /** Optional budget for the ACP initialize handshake (defaults to 45 s). */
  readonly startupTimeoutMs?: number;
  readonly maxMessageBytes?: number;
  readonly platform?: Platform;
}

/**
 * The finite JSON-RPC error code on a thrown value, or undefined when
 * the failure carries none (transport death, our own string-coded
 * AppErrors, timeouts). Only a runtime's own refusal has a numeric
 * code - the SDK copies it onto the Error it rejects with.
 */
function jsonRpcCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function createDeferred(): Deferred {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  // A disconnect nobody awaits must not surface as an unhandled rejection.
  promise.catch(() => undefined);
  return {
    promise,
    resolve: () => {
      resolveFn();
    },
  };
}

export class AcpClient {
  private readonly options: AcpClientOptions;
  private readonly logger: Logger | undefined;
  private readonly registry: ReverseRequestRegistry;
  private readonly requestTimeoutMs: number;

  private app: acp.ClientApp | null = null;
  private connection: ClientConnection | null = null;
  private context: ClientContext | null = null;

  private rootSetValue: RootSet | null = null;
  private fsMethods: FsMethods | null = null;
  private terminalHostValue: TerminalHost | null = null;

  /** Set when an initialize retry dropped the elicitation capability. */
  private elicitationDropped = false;
  private statusValue: AcpClientStatus = "idle";
  private ledgerValue: CapabilityLedger | null = null;
  private disconnectError: ConnectionClosedError | null = null;
  private lastDisconnect: DisconnectEvent | null = null;
  private readonly disconnected = createDeferred();
  private disconnectEmitted = false;
  private startPromise: Promise<CapabilityLedger> | null = null;

  /** Reset callbacks for in-flight idle-timeout requests, keyed by session id. */
  private readonly idleWaiters = new Map<string, Set<() => void>>();

  private readonly updateListeners = new Set<(event: SessionUpdateEvent) => void>();
  private readonly unknownListeners = new Set<(event: UnknownNotificationEvent) => void>();
  private readonly disconnectListeners = new Set<(event: DisconnectEvent) => void>();
  private readonly cleanup: Unsubscribe[] = [];

  constructor(options: AcpClientOptions) {
    this.options = options;
    this.logger = options.logger;
    this.registry = new ReverseRequestRegistry(options.logger);
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  get status(): AcpClientStatus {
    return this.statusValue;
  }

  get ledger(): CapabilityLedger | null {
    return this.ledgerValue;
  }

  get agentInfo(): AgentInfo | null {
    return this.ledgerValue?.agentInfo ?? null;
  }

  get protocolVersion(): 1 | null {
    return this.ledgerValue?.protocolVersion ?? null;
  }

  get terminalHost(): TerminalHost | null {
    return this.terminalHostValue;
  }

  get rootSet(): RootSet | null {
    return this.rootSetValue;
  }

  supports(feature: AgentFeature): boolean {
    return this.ledgerValue?.supported.has(feature) ?? false;
  }

  onUpdate(listener: (event: SessionUpdateEvent) => void): Unsubscribe {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  onUnknownNotification(listener: (event: UnknownNotificationEvent) => void): Unsubscribe {
    this.unknownListeners.add(listener);
    return () => {
      this.unknownListeners.delete(listener);
    };
  }

  onDisconnect(listener: (event: DisconnectEvent) => void): Unsubscribe {
    if (this.disconnectEmitted && this.lastDisconnect !== null) {
      listener(this.lastDisconnect);
      return () => undefined;
    }
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  /** Adds a handler for an extension method; unknown methods get -32601. */
  registerRequestHandler<Params, Result>(
    method: string,
    handler: (params: Params) => Result | Promise<Result>,
  ): void {
    this.registry.register(method, handler);
  }

  async start(): Promise<CapabilityLedger> {
    this.startPromise ??= this.runStart();
    return this.startPromise;
  }

  private async runStart(): Promise<CapabilityLedger> {
    this.statusValue = "starting";
    try {
      if (this.options.projectRoot !== undefined) {
        this.rootSetValue = await buildRootSet(
          {
            cwd: this.options.projectRoot,
            ...(this.options.additionalRoots === undefined
              ? {}
              : { additionalDirectories: this.options.additionalRoots }),
          },
          this.options.platform === undefined ? {} : { platform: this.options.platform },
        );
      }

      this.fsMethods = this.resolveFsMethods();
      this.terminalHostValue = this.resolveTerminalHost();
      const advertisedFor = (): ClientCapabilities =>
        buildAdvertisedCapabilities(
          this.fsMethods,
          this.terminalHostValue,
          this.elicitationDropped ? null : (this.options.handlers?.elicitationCreate ?? null),
        );
      let advertised = advertisedFor();

      this.buildApp();
      this.attachProcess();

      const stream = acp.ndJsonStream(
        Writable.toWeb(this.options.process.stdin as Writable),
        Readable.toWeb(this.options.process.stdout as Readable),
        this.options.maxMessageBytes === undefined
          ? {}
          : { maxMessageBytes: this.options.maxMessageBytes },
      );
      const app = this.app;
      if (app === null) throw new ConnectionClosedError("ACP client app was not built");
      this.connection = app.connect(stream);
      this.context = this.connection.agent;
      void this.connection.closed.then(() => {
        this.handleDisconnect(null, null);
      });

      this.statusValue = "initializing";
      // Initialize runs on the raw SDK request (timeout race only, no
      // disconnect race): a refusal that also ends the connection must
      // reach the catch below as the refusal itself, not as a generic
      // connection-closed - otherwise N7 cannot tell refusal from death.
      const initializeTimeoutMs = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
      const initializeOnce = async (): Promise<InitializeResponse> => {
        const context = this.context;
        if (context === null) throw new ConnectionClosedError("ACP client app was not built");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new StartupTimeoutError(
                `ACP initialize timed out after ${initializeTimeoutMs}ms`,
              ),
            );
          }, initializeTimeoutMs);
          timer.unref?.();
        });
        try {
          const call = context.request<InitializeResponse, unknown>(
            acp.methods.agent.initialize,
            {
              protocolVersion: acp.PROTOCOL_VERSION,
              clientCapabilities: advertised,
              clientInfo: this.options.clientInfo,
            },
          );
          call.catch(() => undefined);
          return await Promise.race([call, timeout]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      let init: InitializeResponse;
      try {
        init = await initializeOnce();
      } catch (error) {
        // Elicitation is UNSTABLE in ACP: a runtime may refuse the
        // handshake over it (N7). Only a confirmed capability refusal -
        // a finite JSON-RPC error code, the runtime's own answer - is
        // retried without the capability, once, and only on a connection
        // still alive. A refusal that ended the connection surfaces as
        // ElicitationRefusedConnectionEndedError so the owner can replace
        // the child after confirmed teardown; transport failures (no
        // numeric code) are never retried here.
        const code = jsonRpcCode(error);
        if (code === undefined) {
          // Transport death mid-handshake: the SDK's own closed error
          // carries no JSON-RPC code. Normalize it to our typed error
          // when the connection is indeed gone; otherwise rethrow.
          if (await this.connectionEnded()) {
            throw new ConnectionClosedError(
              "agent connection closed during initialize",
              { cause: error },
            );
          }
          throw error;
        }
        if (this.elicitationDropped || advertised.elicitation === undefined) throw error;
        this.elicitationDropped = true;
        if (await this.connectionEnded()) {
          this.logger?.warn(
            "elicitation capability refused and ended the connection; signalling child replacement",
            { reason: String(error), code },
          );
          throw new ElicitationRefusedConnectionEndedError(
            "agent refused the elicitation capability and ended the connection " +
              "(JSON-RPC code " +
              String(code) +
              "); the child must be replaced after confirmed teardown",
            { cause: error },
          );
        }
        advertised = advertisedFor();
        this.logger?.warn("elicitation capability refused; retrying initialize without it", {
          reason: String(error),
          code,
        });
        init = await initializeOnce();
      }

      if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
        const error = new ProtocolError(
          `agent requires ACP protocol v${init.protocolVersion}; ` +
            `this client supports v${acp.PROTOCOL_VERSION} only`,
        );
        await this.close({ reason: "unsupported-protocol-version" });
        throw error;
      }

      this.ledgerValue = {
        protocolVersion: 1,
        agentInfo: normalizeAgentInfo(init.agentInfo),
        advertised,
        supported: deriveSupported(init.agentCapabilities),
        authMethods: normalizeAuthMethods(init.authMethods),
        raw: init,
      };
      this.statusValue = "ready";
      this.logger?.info("ACP handshake complete", {
        agent: this.ledgerValue.agentInfo.name,
        agentVersion: this.ledgerValue.agentInfo.version,
        protocolVersion: 1,
      });
      return this.ledgerValue;
    } catch (error) {
      const currentStatus = this.readStatus();
      if (currentStatus !== "closed" && currentStatus !== "failed") {
        this.statusValue = "failed";
        this.logger?.error("ACP client failed to start", { reason: String(error) });
      }
      throw error;
    }
  }

  private readStatus(): AcpClientStatus {
    return this.statusValue;
  }

  private resolveFsMethods(): FsMethods | null {
    const configured = this.options.handlers?.fs;
    if (configured === false) return null;
    if (configured !== undefined) return configured;
    if (this.rootSetValue === null) return null;
    return createFsMethods({ rootSet: this.rootSetValue });
  }

  private resolveTerminalHost(): TerminalHost | null {
    const configured = this.options.handlers?.terminal;
    if (configured === false) return null;
    if (configured !== undefined) return configured;
    if (this.rootSetValue === null) return null;
    return createTerminalHost({
      rootSet: this.rootSetValue,
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
    });
  }

  /** Registers reverse handlers before the connection exists (no early miss). */
  private buildApp(): void {
    const app = acp.client({ name: this.options.clientInfo.name });
    this.app = app;

    if (this.fsMethods !== null) {
      const fs = this.fsMethods;
      this.registry.register(acp.methods.client.fs.readTextFile, (params) =>
        fs.readTextFile(params as acp.ReadTextFileRequest),
      );
      this.registry.register(acp.methods.client.fs.writeTextFile, (params) =>
        fs.writeTextFile(params as acp.WriteTextFileRequest),
      );
      app.onRequest(acp.methods.client.fs.readTextFile, (ctx: ClientRequestContext<acp.ReadTextFileRequest>) =>
        this.dispatchReverse(acp.methods.client.fs.readTextFile, ctx.params),
      );
      app.onRequest(
        acp.methods.client.fs.writeTextFile,
        (ctx: ClientRequestContext<acp.WriteTextFileRequest>) =>
          this.dispatchReverse(acp.methods.client.fs.writeTextFile, ctx.params),
      );
    }

    if (this.terminalHostValue !== null) {
      const terminal = this.terminalHostValue;
      this.registry.register(acp.methods.client.terminal.create, (params) =>
        terminal.create(params as acp.CreateTerminalRequest),
      );
      this.registry.register(acp.methods.client.terminal.output, (params) =>
        terminal.output(params as acp.TerminalOutputRequest),
      );
      this.registry.register(acp.methods.client.terminal.waitForExit, (params) =>
        terminal.waitForExit(params as acp.WaitForTerminalExitRequest),
      );
      this.registry.register(acp.methods.client.terminal.kill, (params) =>
        terminal.kill(params as acp.KillTerminalRequest),
      );
      this.registry.register(acp.methods.client.terminal.release, (params) =>
        terminal.release(params as acp.ReleaseTerminalRequest),
      );
      app.onRequest(acp.methods.client.terminal.create, (ctx: ClientRequestContext<acp.CreateTerminalRequest>) =>
        this.dispatchReverse(acp.methods.client.terminal.create, ctx.params),
      );
      app.onRequest(acp.methods.client.terminal.output, (ctx: ClientRequestContext<acp.TerminalOutputRequest>) =>
        this.dispatchReverse(acp.methods.client.terminal.output, ctx.params),
      );
      app.onRequest(
        acp.methods.client.terminal.waitForExit,
        (ctx: ClientRequestContext<acp.WaitForTerminalExitRequest>) =>
          this.dispatchReverse(acp.methods.client.terminal.waitForExit, ctx.params),
      );
      app.onRequest(acp.methods.client.terminal.kill, (ctx: ClientRequestContext<acp.KillTerminalRequest>) =>
        this.dispatchReverse(acp.methods.client.terminal.kill, ctx.params),
      );
      app.onRequest(acp.methods.client.terminal.release, (ctx: ClientRequestContext<acp.ReleaseTerminalRequest>) =>
        this.dispatchReverse(acp.methods.client.terminal.release, ctx.params),
      );
    }

    const permissionHandler = this.options.handlers?.requestPermission;
    this.registry.register(acp.methods.client.session.requestPermission, (params) => {
      if (permissionHandler === undefined) {
        // Fail closed: no UI means no permission, which the agent reads as deny.
        return { outcome: { outcome: "cancelled" } };
      }
      return permissionHandler(params as RequestPermissionRequest);
    });
    app.onRequest(
      acp.methods.client.session.requestPermission,
      (ctx: ClientRequestContext<RequestPermissionRequest>) =>
        this.dispatchReverse(acp.methods.client.session.requestPermission, ctx.params),
    );

    const elicitationHandler = this.options.handlers?.elicitationCreate;
    this.registry.register(acp.methods.client.elicitation.create, (params) => {
      if (elicitationHandler === undefined) {
        // The capability is not advertised, so answering -32602 is defensive.
        throw new acp.RequestError(-32602, "elicitation is not supported by this client");
      }
      return elicitationHandler(params as CreateElicitationRequest);
    });
    app.onRequest(
      acp.methods.client.elicitation.create,
      (ctx: ClientRequestContext<CreateElicitationRequest>) =>
        this.dispatchReverse(acp.methods.client.elicitation.create, ctx.params),
    );

    app.onNotification(acp.methods.client.session.update, (ctx) => {
      this.noteSessionActivity(ctx.params.sessionId);
      const event: SessionUpdateEvent = {
        sessionId: ctx.params.sessionId,
        update: ctx.params.update,
        raw: ctx.params,
      };
      for (const listener of [...this.updateListeners]) {
        try {
          listener(event);
        } catch (error) {
          this.logger?.error("session update listener failed", { reason: String(error) });
        }
      }
    });

    app.onNotification(acp.methods.client.elicitation.complete, () => {
      // No URL elicitation is advertised; ignore unknown/completed ids.
    });

    app.onNotification("*", (ctx: ClientNotificationContext<unknown>) => {
      this.logger?.warn("unknown agent notification", { method: ctx.method });
      const event: UnknownNotificationEvent = { method: ctx.method, params: ctx.params };
      for (const listener of [...this.unknownListeners]) {
        try {
          listener(event);
        } catch (error) {
          this.logger?.error("unknown notification listener failed", { reason: String(error) });
        }
      }
    });

    app.onRequest("*", async (ctx: ClientRequestContext<unknown>) => {
      if (this.registry.has(ctx.method)) {
        return this.dispatchReverse(ctx.method, ctx.params);
      }
      this.logger?.warn("unhandled agent request", { method: ctx.method });
      throw acp.RequestError.methodNotFound(ctx.method);
    });
  }

  private attachProcess(): void {
    this.cleanup.push(
      this.options.process.onExit((info) => {
        const detail = `agent process exited (code ${String(info.code)}, signal ${String(info.signal)})`;
        this.handleDisconnect(
          info,
          new ConnectionClosedError(detail, { detail: this.options.process.stderrTail(20).join("\n") }),
        );
      }),
    );
  }

  /** Resets idle timers of in-flight prompts waiting on this session's activity. */
  private noteSessionActivity(sessionId: string): void {
    const waiters = this.idleWaiters.get(sessionId);
    if (waiters === undefined) return;
    for (const reset of [...waiters]) reset();
  }

  /**
   * Reverse-request entry point: agent activity for a session (updates and
   * reverse requests alike) resets that session's prompt idle timer, so a
   * turn waiting on a permission answer is activity, not silence.
   */
  private dispatchReverse<Result>(method: string, params: unknown): Promise<Result> {
    if (params !== null && typeof params === "object") {
      const sessionId = (params as { readonly sessionId?: unknown }).sessionId;
      if (typeof sessionId === "string" && sessionId.length > 0) {
        this.noteSessionActivity(sessionId);
      }
    }
    return this.registry.dispatch<Result>(method, params);
  }

  /**
   * Sends a request and races it against disconnection and an optional
   * timeout, so callers never hang on a dead agent. JSON-RPC `-32000` is turned
   * into an actionable auth error (run the official setup; we never read keys).
   *
   * With `idleTimeoutMs`/`idleSessionId` (session/prompt) the timeout is an
   * inactivity window reset by session activity; without them the fixed
   * `timeoutMs` race applies unchanged.
   */
  async request<Result = unknown>(
    method: string,
    params?: unknown,
    options: AcpRequestOptions = {},
  ): Promise<Result> {
    if (this.statusValue === "idle") {
      throw new ConnectionClosedError("ACP client has not been started");
    }
    if (this.statusValue === "closed" || this.statusValue === "failed") {
      throw this.disconnectError ?? new ConnectionClosedError("ACP connection is closed");
    }
    const context = this.context;
    if (context === null) {
      throw new ConnectionClosedError("ACP client has no connection");
    }

    const call = context.request<Result, unknown>(method, params);
    call.catch(() => undefined);
    const racers: Promise<Result>[] = [
      call,
      this.disconnected.promise.then(() => {
        throw this.disconnectError ?? new ConnectionClosedError("ACP connection is closed");
      }),
    ];
    const idleTimeoutMs = options.idleTimeoutMs;
    const idleSessionId = options.idleSessionId;
    const idleCleanup: { readonly dispose: () => void } = { dispose: () => undefined };
    if (
      idleTimeoutMs !== undefined &&
      Number.isFinite(idleTimeoutMs) &&
      idleTimeoutMs > 0 &&
      idleSessionId !== undefined &&
      idleSessionId.length > 0
    ) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let rejectIdle: ((error: PromptIdleTimeoutError) => void) | null = null;
      const arm = (): void => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          rejectIdle?.(
            new PromptIdleTimeoutError(
              `ACP request ${method} timed out after ${idleTimeoutMs}ms of inactivity ` +
                `(session ${idleSessionId})`,
            ),
          );
        }, idleTimeoutMs);
        timer.unref();
      };
      const idlePromise = new Promise<Result>((_resolve, reject) => {
        rejectIdle = reject;
        arm();
      });
      let waiters = this.idleWaiters.get(idleSessionId);
      if (waiters === undefined) {
        waiters = new Set();
        this.idleWaiters.set(idleSessionId, waiters);
      }
      waiters.add(arm);
      const registeredWaiters = waiters;
      (idleCleanup as { dispose: () => void }).dispose = () => {
        registeredWaiters.delete(arm);
        if (registeredWaiters.size === 0) this.idleWaiters.delete(idleSessionId);
        if (timer !== null) clearTimeout(timer);
        timer = null;
      };
      racers.push(idlePromise);
    } else {
      const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        racers.push(
          new Promise<Result>((_resolve, reject) => {
            const timer = setTimeout(() => {
              reject(
                new AppError({
                  code: "internal",
                  message: `ACP request ${method} timed out after ${timeoutMs}ms`,
                }),
              );
            }, timeoutMs);
            timer.unref();
          }),
        );
      }
    }

    try {
      return await Promise.race(racers);
    } catch (error) {
      throw this.translateError(error);
    } finally {
      idleCleanup.dispose();
    }
  }

  notify(method: string, params?: unknown): void {
    if (this.statusValue === "closed" || this.statusValue === "failed") return;
    const context = this.context;
    if (context === null) return;
    void context.notify<unknown>(method, params).catch((error: unknown) => {
      this.logger?.warn("failed to send notification", { method, reason: String(error) });
    });
  }

  async close(options: { reason: string } = { reason: "client-close" }): Promise<void> {
    if (this.statusValue === "closed" || this.statusValue === "closing") return;
    this.statusValue = "closing";
    this.logger?.debug("closing ACP client", { reason: options.reason });
    try {
      await this.terminalHostValue?.releaseAll(options.reason);
    } catch (error) {
      this.logger?.warn("terminal release during close failed", { reason: String(error) });
    }
    try {
      this.connection?.close();
    } catch {
      // Already closed.
    }
    this.finishDisconnect({
      intentional: true,
      error: null,
      exit: null,
      failure: new ConnectionClosedError(`ACP client closed: ${options.reason}`),
    });
  }

  /**
   * Whether the connection has ended, allowing a short grace window
   * for a close already under way to register (N7; the rejection we
   * are handling and the close it caused are delivered in either
   * order, and a refusal frame plus its close can straddle a few ms
   * of stream flushing). The wait runs only on the initialize-failure
   * path, never on success.
   */
  private async connectionEnded(): Promise<boolean> {
    const connection = this.connection;
    if (connection === null) return true;
    const status = (): AcpClientStatus => this.readStatus();
    if (status() === "closed" || status() === "failed") return true;
    let ended = false;
    void connection.closed.then(() => {
      ended = true;
    });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 25);
      timer.unref?.();
    });
    return ended || status() === "closed" || status() === "failed";
  }

  private handleDisconnect(info: ExitInfo | null, error: ConnectionClosedError | null): void {
    if (this.disconnectEmitted) return;
    const detail =
      error?.message ??
      (info === null
        ? "agent connection closed"
        : `agent process exited (code ${String(info.code)}, signal ${String(info.signal)})`);
    this.finishDisconnect({
      intentional: false,
      error: error ?? new ConnectionClosedError(detail),
      exit: info,
      failure:
        error ??
        new ConnectionClosedError(detail, {
          detail: this.options.process.stderrTail(20).join("\n"),
        }),
    });
  }

  private finishDisconnect(input: {
    readonly intentional: boolean;
    readonly error: Error | null;
    readonly exit: ExitInfo | null;
    readonly failure: ConnectionClosedError;
  }): void {
    if (this.disconnectEmitted) return;
    this.disconnectEmitted = true;
    this.disconnectError = input.failure;
    this.statusValue = input.intentional ? "closed" : "failed";
    this.disconnected.resolve();
    for (const unsubscribe of this.cleanup.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // Cleanup must never throw during teardown.
      }
    }
    if (!input.intentional) {
      void this.terminalHostValue?.releaseAll("connection-lost").catch(() => undefined);
      this.logger?.warn("ACP connection lost", {
        reason: input.error?.message ?? "closed",
      });
    }
    const event: DisconnectEvent = {
      intentional: input.intentional,
      error: input.error,
      exit: input.exit,
    };
    this.lastDisconnect = event;
    for (const listener of [...this.disconnectListeners]) {
      try {
        listener(event);
      } catch (error) {
        this.logger?.error("disconnect listener failed", { reason: String(error) });
      }
    }
  }

  private translateError(error: unknown): unknown {
    if (
      this.disconnectError !== null &&
      (this.statusValue === "failed" || this.statusValue === "closed")
    ) {
      return this.disconnectError;
    }
    if (error instanceof acp.RequestError) {
      if (
        error.code === -32000 ||
        error.code === -32001 ||
        /Missing API key/i.test(error.message)
      ) {
        return new AuthRequiredError(
          `Agent authentication required: ${error.message} ` +
            "Run the official Vibe setup (vibe-acp --setup) and retry.",
          { cause: error },
        );
      }
    }
    return error;
  }
}

function buildAdvertisedCapabilities(
  fs: FsMethods | null,
  terminal: TerminalHost | null,
  elicitation: ElicitationHandler | null,
): ClientCapabilities {
  const advertised: ClientCapabilities = {};
  if (fs !== null) {
    advertised.fs = { readTextFile: true, writeTextFile: true };
  }
  if (terminal !== null) {
    advertised.terminal = true;
  }
  if (elicitation !== null) {
    advertised.elicitation = { form: {} };
  }
  return advertised;
}

function normalizeAgentInfo(info: InitializeResponse["agentInfo"]): AgentInfo {
  if (info === null || info === undefined) return { name: "unknown", version: "unknown" };
  return {
    name: typeof info.name === "string" ? info.name : "unknown",
    version: typeof info.version === "string" ? info.version : "unknown",
    ...(typeof info.title === "string" ? { title: info.title } : {}),
  };
}

function normalizeAuthMethods(methods: InitializeResponse["authMethods"]): readonly AuthMethod[] {
  const result: AuthMethod[] = [];
  for (const method of methods ?? []) {
    if (typeof method?.id !== "string") continue;
    result.push({
      id: method.id,
      name: typeof method.name === "string" ? method.name : method.id,
      ...(typeof method.description === "string" ? { description: method.description } : {}),
    });
  }
  return result;
}

/** Reads agent capabilities only; never infers features from a version. */
function deriveSupported(
  capabilities: InitializeResponse["agentCapabilities"],
): ReadonlySet<AgentFeature> {
  const supported = new Set<AgentFeature>();
  if (capabilities === null || capabilities === undefined) return supported;
  if (capabilities.loadSession === true) supported.add("session.load");

  const sessions = capabilities.sessionCapabilities;
  if (sessions?.list) supported.add("session.list");
  if (sessions?.resume) supported.add("session.resume");
  // `fork` is unstable ACP: older SDK typings do not declare the field.
  if ((sessions as { readonly fork?: unknown } | undefined)?.fork) {
    supported.add("session.fork");
  }
  if (sessions?.close) supported.add("session.close");
  if (sessions?.delete) supported.add("session.delete");
  if (sessions?.additionalDirectories) supported.add("session.additionalDirectories");
  if (sessions?.systemPrompt) supported.add("session.systemPrompt");

  const prompt = capabilities.promptCapabilities;
  if (prompt?.image === true) supported.add("prompt.image");
  if (prompt?.audio === true) supported.add("prompt.audio");
  if (prompt?.embeddedContext === true) supported.add("prompt.embeddedContext");

  if (capabilities.auth?.logout !== null && capabilities.auth?.logout !== undefined) {
    supported.add("auth.logout");
  }
  return supported;
}
