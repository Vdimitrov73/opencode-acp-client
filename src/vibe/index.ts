/**
 * Reusable, Ink-free ACP core facade (consumer A: src/app.ts and the CLI;
 * consumer B: the OpenCode plugin over `opencode-acp-client/vibe`).
 *
 * Contract: docs/plan/20261124-opencode-vibe-plugin/architecture.md section 3.
 * This module only composes the existing modules (core, logging, config,
 * process, acp, session, state, permissions); it never forks ACP logic and
 * imports nothing from src/tui or src/cli. That invariant is enforced by
 * tests/unit/vibe-imports.test.ts, which is the only automated enforcement
 * (the ESLint config carries mandate rules only, no import-direction rules).
 *
 * Ownership: one facade instance owns one process manager, ACP client, session
 * manager, state store and permission manager. Session creation is explicit via
 * `createSession()`; per-invocation cleanup is `dispose()`, which is idempotent
 * and safe after a connection loss.
 */

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  CapabilityLedger,
  DisconnectEvent,
  SessionUpdateEvent,
} from "../acp/index.js";
import { AcpClient, CLIENT_NAME, type AcpClientHandlers } from "../acp/index.js";
import type { AppConfig } from "../core/config.js";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
} from "../core/config.js";
import { AppError } from "../core/errors.js";
import type { ConfigOption } from "../core/types.js";
import type { Logger } from "../core/logging.js";
import type { PendingPermission } from "../core/permissions.js";
import type { Unsubscribe } from "../core/types.js";
import { NULL_LOGGER } from "../logging/index.js";
import { PermissionManager, pickAutoAllowOption } from "../permissions/index.js";
import { ProcessManager, type ManagedProcessHandle } from "../process/index.js";
import {
  SessionManager,
  type PromptBlock,
  type PromptResult,
  type SessionHandle,
} from "../session/index.js";
import { createStateStore, type StateStore } from "../state/index.js";
import { ActivityEmitter, type ActivityEvent } from "./activity.js";

export type { PendingPermission } from "../core/permissions.js";
export type { CapabilityLedger, DisconnectEvent, SessionUpdateEvent } from "../acp/index.js";
export type {
  PromptBlock,
  PromptResult,
  SessionHandle,
  WorkspaceTrust,
} from "../session/index.js";
export { MAX_MODEL_ALIAS_CHARS } from "../session/index.js";
export type { ConfigOption, ConfigOptionChoice } from "../core/types.js";
export type { Unsubscribe } from "../core/types.js";
export {
  ACTIVITY_CAPS,
  ActivityEmitter,
  sanitizeActivityText,
  truncateSurrogateSafe,
} from "./activity.js";
export type {
  ActivityCost,
  ActivityEvent,
  ActivityEventBase,
  ActivityEventType,
  ActivityPlanEntry,
  ActivityToolDiff,
  AssistantActivityEvent,
  LifecycleActivityEvent,
  PermissionActivityEvent,
  ToolActivityEvent,
  UsageDiagActivityEvent,
} from "./activity.js";
export {
  DEFAULT_REDACTION_PATTERNS,
  REDACTED,
  SecretRedactor,
} from "../logging/index.js";

export interface VibeCoreOptions {
  /** Project directory; realpath-resolved by SessionManager.newSession. */
  readonly projectDir: string;
  /** Omitted means the existing discovery chain (config -> PATH -> known). */
  readonly executablePath?: string;
  /** Literal agent argv (spawned as an array with `shell: false`). */
  readonly args?: readonly string[];
  /** Explicit env overrides on top of the process/env.ts allowlist. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly logger?: Logger;
  readonly config?: Pick<
    AppConfig,
    "startupTimeoutMs" | "requestTimeoutMs" | "permissionPolicy"
  >;
  /** How long an unanswered permission request waits before it is denied. */
  readonly permissionTimeoutMs?: number;
  /** How long session/cancel waits for the agent before settling locally. */
  readonly cancelTimeoutMs?: number;
  /**
   * Injected permission decision callback. `allow_once` resolves the request's
   * dynamically classified single-use allow option (permissions/policy.ts:
   * classifyOption(optionId) === "allow" && kind !== "allow_always"); a missing
   * one-time option, `deny`, a handler error or a timeout answers `cancelled`,
   * which the agent reads as deny. Without a handler the manager keeps its
   * fail-closed/interactive behavior and the consumer answers through
   * `agent.permissions`.
   */
  readonly permissionHandler?: (
    request: PendingPermission,
  ) => Promise<{ readonly kind: "allow_once" } | { readonly kind: "deny" }>;
  readonly onEvent?: (event: SessionUpdateEvent) => void;
  /**
   * ACP client handler overrides handed to `AcpClient`. Passing
   * `{ fs: false, terminal: false }` advertises neither client capability,
   * so the agent keeps its native tools (plugin consumers do this so every
   * operation flows through OpenCode permission asserts). Omitted keeps the
   * CLI defaults: jail-guarded fs/terminal handlers for the project root.
   */
  readonly handlers?: AcpClientHandlers;
  /**
   * Normalized activity stream (layer-1 sanitized, thought text discarded).
   * Additive: `onEvent` and its consumers keep their exact behavior.
   */
  readonly onActivity?: (event: ActivityEvent) => void;
  readonly onDisconnect?: (event: DisconnectEvent) => void;
}

export interface VibeAgent {
  /** Unique per facade instance; tags every `onActivity` event. */
  readonly invocationId: string;
  readonly projectDir: string;
  readonly executablePath: string;
  readonly pid: number;
  readonly ledger: CapabilityLedger;
  /** Underlying handles, exposed so consumers keep their own wiring. */
  readonly client: AcpClient;
  readonly session: SessionManager;
  readonly permissions: PermissionManager;
  readonly store: StateStore;
  readonly processManager: ProcessManager;
  /** ACP session/new for the project directory; one session per client. */
  createSession(): Promise<SessionHandle>;
  /**
   * Selects the model for the active session (session/set_config_option,
   * config id "model"), validated against the aliases advertised at
   * session/new and confirmed by the agent's response. Call after
   * createSession() and before runTask(); throws SessionError (or
   * PromptInFlightError mid-turn) without sending any prompt.
   */
  setModel(model: string): Promise<ConfigOption>;
  /**
   * Sets any advertised `select` config option (e.g. "thinking") for the
   * active session, with the same advertised-value validation and response
   * confirmation as setModel. Call after createSession(), before runTask().
   */
  setConfigOption(configId: string, value: string): Promise<ConfigOption>;
  /**
   * One task = one prompt. Aborting `opts.signal` cancels the turn
   * (session/cancel plus deny-all pending permissions) and the d18b70b
   * turn-closed gate drops the agent's trailing notifications.
   */
  runTask(
    prompt: string | readonly PromptBlock[],
    opts?: { readonly signal?: AbortSignal },
  ): Promise<PromptResult>;
  /** session/cancel + cancelAllPending("session-cancel"). */
  cancel(): void;
  /** Gated session/close (when advertised) plus client close. */
  close(): Promise<void>;
  /** Idempotent full teardown, safe after a connection loss. */
  dispose(): Promise<void>;
}

/** Bounded teardown ladder, mirroring src/app.ts runStop. */
const SHUTDOWN_OPTIONS = {
  stdinEndWaitMs: 1_000,
  termWaitMs: 1_000,
  killWaitMs: 500,
  postExitDrainMs: 150,
} as const;

const DEFAULT_CLIENT_INFO = { name: CLIENT_NAME, version: "0.0.0" } as const;

export async function createVibeAgent(
  options: VibeCoreOptions,
): Promise<VibeAgent> {
  const logger = options.logger ?? NULL_LOGGER;
  const startupTimeoutMs =
    options.config?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const requestTimeoutMs =
    options.config?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const projectDir = resolve(options.projectDir);

  const invocationId = randomUUID();
  // No sink means no mapping work: consumer A keeps its exact update path.
  const activity =
    options.onActivity === undefined
      ? null
      : new ActivityEmitter({
          invocationId,
          onActivity: options.onActivity,
          logger,
        });
  activity?.invocationStarted();

  const processManager = new ProcessManager({ logger, startupTimeoutMs });
  const store = createStateStore({ projectDir });
  const permissions = new PermissionManager({
    logger,
    ...(options.config?.permissionPolicy === undefined
      ? {}
      : { policy: { defaultMode: options.config.permissionPolicy } }),
    ...(options.permissionTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.permissionTimeoutMs }),
  });

  let handle: ManagedProcessHandle | null = null;
  let client: AcpClient | null = null;
  let session: SessionManager | null = null;
  let disposePromise: Promise<void> | null = null;
  // The last disconnect's intent drives process_exited.intentional.
  let exitIntentional = true;
  const cleanups: Unsubscribe[] = [];

  const cleanupAll = (): void => {
    for (const unsubscribe of cleanups.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // Teardown listeners are best effort.
      }
    }
  };

  const runDispose = async (reason: string): Promise<void> => {
    // A lost connection answers its pending requests as connection-lost; a
    // deliberate teardown answers them as shutdown.
    permissions.cancelAllPending(
      client?.status === "failed" ? "connection-lost" : "shutdown",
    );
    const activeSession = session;
    const activeClient = client;
    if (activeSession !== null) {
      try {
        await activeSession.shutdown();
      } catch (error) {
        logger.warn("session shutdown failed", { reason: messageOf(error) });
      }
    } else if (activeClient !== null) {
      try {
        await activeClient.close({ reason });
      } catch (error) {
        logger.warn("ACP close failed", { reason: messageOf(error) });
      }
    }
    cleanupAll();

    const activeHandle = handle;
    if (activeHandle !== null) {
      try {
        await processManager.shutdown(activeHandle, SHUTDOWN_OPTIONS);
      } catch (error) {
        logger.warn("process shutdown failed", { reason: messageOf(error) });
      }
      try {
        await activeHandle.waitForExit(2_000);
      } catch {
        activeHandle.kill("SIGKILL");
        processManager.killAllSync();
      }
      if (activeHandle.running) processManager.killAllSync();
    }
    const exit = activeHandle?.exitInfo ?? null;
    if (activeHandle !== null) {
      activity?.processExited({
        code: exit?.code ?? null,
        signal: exit?.signal ?? null,
        intentional: exitIntentional,
      });
    }
    store.setConnection("closed", reason);
  };

  const dispose = (reason: string): Promise<void> => {
    disposePromise ??= runDispose(reason);
    return disposePromise;
  };

  const requireSession = (): SessionManager => {
    if (session === null) {
      throw new AppError({
        code: "internal",
        message: "vibe agent has no session manager",
      });
    }
    return session;
  };

  const cancel = (): void => {
    if (session === null) return;
    // Close the activity turn first: trailing updates are then dropped, and the
    // permissions cancelled below are post-terminal informational noise.
    activity?.cancelTurn();
    try {
      session.cancel();
    } catch (error) {
      logger.warn("cancel failed", { reason: messageOf(error) });
    }
  };

  const runTask = async (
    prompt: string | readonly PromptBlock[],
    opts: { readonly signal?: AbortSignal } = {},
  ): Promise<PromptResult> => {
    const signal = opts.signal;
    // Never send a prompt for an already-aborted task.
    signal?.throwIfAborted();
    const active = requireSession();
    activity?.promptSubmitted();
    const onAbort = (): void => {
      cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await active.promptContent(
        typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt,
      );
      activity?.settleCompleted(result.stopReason);
      return result;
    } catch (error) {
      activity?.fail(messageOf(error));
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };

  const createSession = async (): Promise<SessionHandle> => {
    const created = await requireSession().newSession(projectDir);
    activity?.sessionCreated(created);
    return created;
  };

  const setModel = async (model: string): Promise<ConfigOption> =>
    requireSession().setModel(model);

  const setConfigOption = async (
    configId: string,
    value: string,
  ): Promise<ConfigOption> => requireSession().setConfigOption(configId, value);

  const close = async (): Promise<void> => {
    if (session === null) return;
    await session.shutdown();
  };

  const answerPermission = (request: PendingPermission): void => {
    const handler = options.permissionHandler;
    if (handler === undefined) return;
    void (async (): Promise<void> => {
      let allowed = false;
      try {
        const decision = await handler(request);
        allowed = decision?.kind === "allow_once";
      } catch (error) {
        // A broken bridge fails closed; the agent receives a deny.
        logger.warn("permission handler failed; denying", {
          requestId: request.id,
          reason: messageOf(error),
        });
      }
      try {
        // pickAutoAllowOption is the locked reverse mapping: the first option
        // whose classifyOption() is "allow" with kind !== "allow_always", so a
        // session/permanent/always grant is never selected.
        const optionId = allowed ? pickAutoAllowOption(request.options) : null;
        permissions.answer(request.id, optionId ?? "cancelled");
      } catch (error) {
        // Already settled by cancelAllPending, the permission timeout or a
        // previous answer: the wire response is out, nothing left to do.
        logger.debug("permission answer skipped", {
          requestId: request.id,
          reason: messageOf(error),
        });
      }
    })();
  };

  try {
    store.setConnection("starting");
    const executablePath =
      options.executablePath === undefined
        ? await processManager.resolveExecutablePath()
        : await processManager.resolveExecutablePath({
            executablePath: options.executablePath,
          });

    handle = await processManager.spawnAgent({
      executable: executablePath,
      args: [...(options.args ?? [])],
      cwd: projectDir,
      env: options.env ?? {},
      startupTimeoutMs,
      label: CLIENT_NAME,
    });
    activity?.processStarted(handle.pid);

    client = new AcpClient({
      process: handle,
      clientInfo: options.clientInfo ?? DEFAULT_CLIENT_INFO,
      projectRoot: projectDir,
      ...(options.handlers === undefined ? {} : { handlers: options.handlers }),
      logger,
      requestTimeoutMs,
    });
    const ledger = await client.start();
    activity?.acpInitialized(ledger);

    // Installed after start(): the last registration wins over the client's
    // fail-closed default, and no tool call can precede session creation.
    permissions.registerAsHandler(client);
    store.setConnection("ready");

    const created = new SessionManager({
      client,
      store,
      logger,
      projectDir,
      ...(options.cancelTimeoutMs === undefined
        ? {}
        : { cancelTimeoutMs: options.cancelTimeoutMs }),
    });
    session = created;

    cleanups.push(
      created.onCancel(() => {
        permissions.cancelAllPending("session-cancel");
      }),
    );
    cleanups.push(
      client.onUpdate((event) => {
        try {
          options.onEvent?.(event);
        } catch (error) {
          logger.error("onEvent handler failed", { reason: messageOf(error) });
        }
        if (activity === null) return;
        try {
          activity.mapSessionUpdate(event);
        } catch (error) {
          logger.error("activity mapping failed", { reason: messageOf(error) });
        }
      }),
    );
    cleanups.push(
      client.onDisconnect((event) => {
        exitIntentional = event.intentional;
        if (!event.intentional) {
          const detail = event.error?.message ?? "agent connection lost";
          store.setConnection("failed", detail);
          permissions.cancelAllPending("connection-lost");
          logger.warn("agent disconnected", { reason: detail });
          activity?.fail(detail);
        }
        try {
          options.onDisconnect?.(event);
        } catch (error) {
          logger.error("onDisconnect handler failed", {
            reason: messageOf(error),
          });
        }
      }),
    );
    if (activity !== null) {
      cleanups.push(
        permissions.subscribe((event) => {
          try {
            activity.permissionEvent(event);
          } catch (error) {
            logger.error("activity permission mapping failed", {
              reason: messageOf(error),
            });
          }
          if (event.type === "request") answerPermission(event.request);
        }),
      );
    } else if (options.permissionHandler !== undefined) {
      cleanups.push(
        permissions.subscribe((event) => {
          if (event.type === "request") answerPermission(event.request);
        }),
      );
    }

    return {
      invocationId,
      projectDir,
      executablePath,
      pid: handle.pid,
      ledger,
      client,
      session: created,
      permissions,
      store,
      processManager,
      createSession,
      setModel,
      setConfigOption,
      runTask,
      cancel,
      close,
      dispose: () => dispose("dispose"),
    };
  } catch (error) {
    store.setConnection("failed", messageOf(error));
    activity?.fail(messageOf(error));
    await dispose("startup-failed").catch(() => undefined);
    throw error;
  }
}

/** Plugin-safe global guard: one `exit` reap, no signal handlers, no exitCode. */
export { installReapOnlyGuard } from "../process/index.js";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
