/**
 * Session manager (component 4, docs/architecture.md 7.3).
 *
 * Owns the lifecycle of exactly one ACP session at a time: session/new with an
 * absolute cwd, prompt turns, cancel, and the strictly capability-gated
 * load/list/close operations. It holds no conversation database: the agent owns
 * history and replays it through session/update, which this module routes into
 * the state store.
 *
 * Two rules shape the code:
 * - never advertise or use a gated feature: load/list/close ask the capability
 *   ledger first and throw CapabilityError instead of probing a version;
 * - never touch credentials: an auth failure becomes an instruction to run the
 *   official Vibe CLI setup.
 */

import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type { AcpClient, SessionUpdateEvent } from "../acp/index.js";
import type { AgentFeature } from "../core/capabilities.js";
import {
  AppError,
  AuthRequiredError,
  CapabilityError,
  ConfigOptionRejectedError,
  PromptIdleTimeoutError,
  toSessionId,
} from "../core/index.js";
import { DEFAULT_PROMPT_IDLE_TIMEOUT_MS } from "../core/config.js";
import type { Logger } from "../core/logging.js";
import type {
  ConfigOption,
  ConfigOptionChoice,
  SessionId,
  SessionMode,
  SessionSummary,
  StopReason,
  Unsubscribe,
  Usage,
} from "../core/index.js";
import type { StateStore } from "../state/index.js";
import {
  AuthError,
  PromptInFlightError,
  SessionError,
  type McpServerEntry,
  type PromptBlock,
  type PromptResult,
  type SessionHandle,
  type SessionListOptions,
  type SessionListPage,
  type WorkspaceTrust,
} from "./types.js";

export const DEFAULT_CANCEL_TIMEOUT_MS = 5_000;

/** Longest accepted model alias for setModel (matches the plugin schema). */
export const MAX_MODEL_ALIAS_CHARS = 200;

/** Shown on every auth failure; the fix lives in the official CLI, not here. */
export const AUTH_SETUP_HINT =
  "Run 'vibe --setup' and see docs.mistral.ai/vibe/code/cli/install-setup " +
  "for the official Vibe CLI setup. This client never reads, copies or stores " +
  "Vibe credentials.";

/** One prompt at a time; a second prompt is rejected, not queued. */
export interface PromptOptions {
  /** Optional expectation used by callers holding a stale session id. */
  readonly sessionId?: string;
}

/** The permissions module registers this so session/cancel answers its queue. */
export type CancelHook = () => void;

export interface SessionManagerOptions {
  readonly client: AcpClient;
  readonly store: StateStore;
  readonly logger?: Logger;
  readonly now?: () => number;
  /** How long to wait for the agent to answer session/cancel before settling. */
  readonly cancelTimeoutMs?: number;
  /**
   * Inactivity window for session/prompt (default 300 s): a prompt fails
   * only when no session update arrives for this long, then the turn is
   * cancelled agent-side. Streaming turns may run arbitrarily long.
   */
  readonly promptIdleTimeoutMs?: number;
  /** Fallback cwd for load() before any session has been created. */
  readonly projectDir?: string;
}

interface PendingPrompt {
  readonly sessionId: SessionId;
  readonly startedAt: number;
  settled: boolean;
  cancelled: boolean;
  /** Set when the idle timeout fired: a late agent response must be ignored. */
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  resolve(result: PromptResult): void;
  reject(error: unknown): void;
}

const STOP_REASONS: ReadonlySet<string> = new Set<StopReason>([
  "end_turn",
  "cancelled",
  "max_tokens",
  "max_turn_requests",
  "refusal",
]);

export class SessionManager {
  private readonly client: AcpClient;
  private readonly store: StateStore;
  private readonly logger: Logger | undefined;
  private readonly now: () => number;
  private readonly cancelTimeoutMs: number;
  private readonly promptIdleTimeoutMs: number;
  private readonly cancelHooks = new Set<CancelHook>();

  private activeSession: SessionHandle | null = null;
  private loadingSessionId: string | null = null;
  private lastProjectDir: string | null;
  private pendingPrompt: PendingPrompt | null = null;
  private listedSessions: readonly SessionSummary[] = [];
  private unsubscribeUpdates: Unsubscribe | null;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: SessionManagerOptions) {
    this.client = options.client;
    this.store = options.store;
    this.logger = options.logger;
    this.now = options.now ?? ((): number => Date.now());
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
    this.promptIdleTimeoutMs =
      options.promptIdleTimeoutMs ?? DEFAULT_PROMPT_IDLE_TIMEOUT_MS;
    this.lastProjectDir =
      options.projectDir === undefined ? null : resolve(options.projectDir);
    // One listener for the client's lifetime; updates are routed per session so
    // a stray update cannot be folded into the wrong conversation.
    this.unsubscribeUpdates = this.client.onUpdate((event) => {
      this.routeUpdate(event);
    });
  }

  get active(): SessionHandle | null {
    return this.activeSession;
  }

  /** Last session/list result; the view model has no separate list slot yet. */
  get sessions(): readonly SessionSummary[] {
    return this.listedSessions;
  }

  /** Registers the permissions cancel-all hook; returns an unsubscribe. */
  onCancel(handler: CancelHook): Unsubscribe {
    this.cancelHooks.add(handler);
    return (): void => {
      this.cancelHooks.delete(handler);
    };
  }

  /**
   * Creates a session for `projectDir`. The path is resolved and realpath'd so
   * the agent receives the same absolute cwd the filesystem guards use.
   */
  async newSession(
    projectDir: string,
    options: { readonly mcpServers?: readonly McpServerEntry[] } = {},
  ): Promise<SessionHandle> {
    if (this.activeSession !== null) {
      throw new SessionError(
        `a session is already active (${this.activeSession.sessionId}); close it before creating another`,
      );
    }
    if (this.pendingPrompt !== null) {
      throw new PromptInFlightError("a prompt is still in flight; cancel it first");
    }
    const cwd = await resolveProjectDir(projectDir);

    let response: acp.NewSessionResponse;
    try {
      response = await this.client.request<acp.NewSessionResponse>(
        acp.methods.agent.session.new,
        { cwd, mcpServers: [...(options.mcpServers ?? [])] },
      );
    } catch (error) {
      throw this.sessionFailure(error, "session/new");
    }

    const rawId: unknown = response.sessionId;
    if (typeof rawId !== "string" || rawId.length === 0) {
      throw new SessionError("agent returned an empty session id from session/new");
    }
    const handle: SessionHandle = {
      sessionId: toSessionId(rawId),
      cwd,
      createdAt: this.now(),
      modes: mapModes(response.modes),
      configOptions: mapConfigOptions(response.configOptions),
      ...workspaceTrustOf(response),
      resumed: false,
    };
    this.activeSession = handle;
    this.lastProjectDir = cwd;
    this.store.setSessionInfo(handle.sessionId, cwd, null);
    this.logger?.info("session opened", {
      sessionId: handle.sessionId,
      cwd,
      resumed: false,
    });
    return handle;
  }

  /** Selects the `model` config option; see setConfigOption. */
  async setModel(model: string): Promise<ConfigOption> {
    return this.setConfigOption("model", model);
  }

  /**
   * Sets one advertised `select` config option for the active session via
   * session/set_config_option. The value is validated against the choices the
   * agent advertised in session/new, and the returned config options must
   * confirm the selection; any mismatch throws before a prompt is sent, so a
   * bad value never spends a model turn.
   */
  async setConfigOption(configId: string, value: string): Promise<ConfigOption> {
    if (
      typeof configId !== "string" ||
      configId.trim().length === 0 ||
      configId.length > 100 ||
      /[\u0000-\u001f\u007f]/.test(configId) ||
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.length > MAX_MODEL_ALIAS_CHARS ||
      /[\u0000-\u001f\u007f]/.test(value)
    ) {
      throw new SessionError(
        `config selection requires a non-empty id and a non-empty value of at most ` +
          `${MAX_MODEL_ALIAS_CHARS} characters, both without control characters`,
      );
    }
    const handle = this.activeSession;
    if (handle === null) {
      throw new SessionError("no session is active; call newSession() or load() first");
    }
    if (this.pendingPrompt !== null) {
      throw new PromptInFlightError(
        `a prompt is already in flight for session '${handle.sessionId}'; ` +
          "wait for it to settle or cancel it first",
      );
    }
    const advertised = handle.configOptions?.find((option) => option.id === configId) ?? null;
    if (advertised === null || advertised.type !== "select") {
      throw new SessionError(
        `agent does not advertise a selectable '${configId}' for session ${handle.sessionId}; ` +
          `cannot select ${configId} '${value}'`,
      );
    }
    const choices = advertised.options ?? [];
    if (choices.length > 0 && !choices.some((choice) => choice.value === value)) {
      const listed = choices
        .slice(0, 16)
        .map((choice) => choice.value)
        .join(", ");
      const extra = choices.length > 16 ? `, and ${choices.length - 16} more` : "";
      throw new SessionError(
        `unknown ${configId} '${value}' for session ${handle.sessionId}; advertised values: ${listed}${extra}`,
      );
    }

    const sendOnce = async (): Promise<acp.SetSessionConfigOptionResponse> => {
      try {
        return await this.client.request<acp.SetSessionConfigOptionResponse>(
          acp.methods.agent.session.setConfigOption,
          { sessionId: handle.sessionId, configId, value },
        );
      } catch (error) {
        if (
          error instanceof acp.RequestError &&
          !isAuthFailure(error) &&
          (error.code === -32602 || error.code === -32002)
        ) {
          // The agent refused this specific option/value. Do not carry the
          // raw agent text; callers distinguish this from local validation
          // and transport failures by type.
          throw new ConfigOptionRejectedError(configId, value);
        }
        throw this.sessionFailure(error, "session/set_config_option");
      }
    };
    let response = await sendOnce();
    let updated = mapConfigOptions(response?.configOptions);
    let confirmed = updated?.find((option) => option.id === configId) ?? null;
    if ((confirmed === null || confirmed.value !== value) && configId === "model") {
      // F9/F10 (live-diagnosed 2026-12-12): a model snapshot can report the
      // previous model while the switch is applied - most often because a
      // named agent pinning `active_model` overrides the snapshot entirely
      // (consumers reset that pin before selecting; see the provider's
      // agentResetOptionId). Re-issuing the identical write once covers a
      // genuinely lagging snapshot; if it still does not confirm the
      // requested model, confirmation fails below and no prompt is ever
      // dispatched on a mismatched model. Other options keep the strict
      // single confirmation, except thought_level (below).
      response = await sendOnce();
      updated = mapConfigOptions(response?.configOptions);
      confirmed = updated?.find((option) => option.id === configId) ?? null;
    }
    // Thought-level snapshots are stale by construction in vibe-acp
    // (live-diagnosed 2026-12-12, Windows probe): a thinking write
    // persists the per-model level to shared config - the value
    // generation runs at - but the response snapshot always shows the
    // model's catalog default and never moves within a session, so
    // snapshot equality is unsatisfiable for any non-default level.
    // The write acknowledgement plus the advertised-choice validation
    // above are the confirmation for thought_level; a missing option
    // in the response still fails. Model and other options require
    // exact snapshot equality.
    const isThoughtLevel = advertised.category === "thought_level";
    if (confirmed === null || (!isThoughtLevel && confirmed.value !== value)) {
      const current =
        confirmed === null
          ? `no ${configId} option in the response`
          : `value '${String(confirmed.value)}'`;
      throw new SessionError(
        `agent did not confirm ${configId} selection '${value}' for session ${handle.sessionId} (${current})`,
      );
    }
    this.activeSession = { ...handle, configOptions: updated };
    this.logger?.info("config option selected", { sessionId: handle.sessionId, configId, value });
    return confirmed;
  }

  /** Sends one text prompt and resolves with the agent's stop reason. */
  async prompt(text: string, options: PromptOptions = {}): Promise<PromptResult> {
    return this.promptContent([{ type: "text", text }], options);
  }

  /** Sends one multi-block prompt (text plus optional image blocks). */
  async promptContent(
    blocks: readonly PromptBlock[],
    options: PromptOptions = {},
  ): Promise<PromptResult> {
    const sessionId = this.getSessionId();
    this.assertSessionId(options.sessionId);
    if (
      blocks.length === 0 ||
      blocks[0]?.type !== "text" ||
      typeof blocks[0].text !== "string" ||
      blocks[0].text.length === 0
    ) {
      throw new SessionError("prompt requires a non-empty leading text block");
    }
    if (blocks.length > 64) {
      throw new SessionError("prompt exceeds the maximum block count");
    }
    if (this.pendingPrompt !== null) {
      throw new PromptInFlightError(
        `a prompt is already in flight for session '${sessionId}'; ` +
          "wait for it to settle or cancel it first",
      );
    }

    let settle: (result: PromptResult) => void = () => undefined;
    let fail: (error: unknown) => void = () => undefined;
    const outcome = new Promise<PromptResult>((resolvePromise, rejectPromise) => {
      settle = resolvePromise;
      fail = rejectPromise;
    });

    const startedAt = this.now();
    const pending: PendingPrompt = {
      sessionId,
      startedAt,
      settled: false,
      cancelled: false,
      timedOut: false,
      timer: null,
      resolve: (result) => {
        if (pending.settled) return;
        pending.settled = true;
        this.clearPending(pending);
        settle(result);
      },
      reject: (error) => {
        if (pending.settled) return;
        pending.settled = true;
        this.clearPending(pending);
        fail(error);
      },
    };
    this.pendingPrompt = pending;
    // Reopen the store's turn: a previous cancel closed it so trailing agent
    // notifications could not resurrect a finalized cancelled turn.
    this.store.beginTurn();

    void this.client
      .request<acp.PromptResponse>(
        acp.methods.agent.session.prompt,
        {
          sessionId,
          prompt: [...blocks],
        },
        { idleTimeoutMs: this.promptIdleTimeoutMs, idleSessionId: sessionId },
      )
      .then(
        (response) => {
          this.completePrompt(pending, response);
        },
        (error: unknown) => {
          this.failPrompt(pending, error);
        },
      );

    return outcome;
  }

  /**
   * Asks the agent to stop the current turn. The pending prompt is settled
   * locally after `cancelTimeoutMs` even if the agent never answers, so cancel
   * can never hang the UI.
   */
  cancel(expectedSessionId?: string): void {
    const sessionId = this.getSessionId();
    this.assertSessionId(expectedSessionId);
    this.invokeCancelHooks();

    const pending = this.pendingPrompt;
    if (pending === null) {
      this.client.notify(acp.methods.agent.session.cancel, { sessionId });
      return;
    }
    if (pending.cancelled) return;

    pending.cancelled = true;
    this.store.cancel();
    this.client.notify(acp.methods.agent.session.cancel, { sessionId });
    pending.timer = setTimeout(() => {
      pending.timer = null;
      pending.resolve({
        stopReason: "cancelled",
        durationMs: this.now() - pending.startedAt,
      });
    }, this.cancelTimeoutMs);
    pending.timer.unref();
  }

  /** session/list, only when the agent advertised sessionCapabilities.list. */
  async list(options: SessionListOptions = {}): Promise<SessionListPage> {
    this.requireFeature("session.list", "session/list");
    const params: Record<string, unknown> = {};
    if (options.cwd !== undefined) params["cwd"] = resolve(options.cwd);
    if (options.cursor !== undefined) params["cursor"] = options.cursor;

    let response: acp.ListSessionsResponse;
    try {
      response = await this.client.request<acp.ListSessionsResponse>(
        acp.methods.agent.session.list,
        params,
      );
    } catch (error) {
      throw this.sessionFailure(error, "session/list");
    }
    const sessions = (response.sessions ?? []).map(mapSessionInfo);
    this.listedSessions = sessions;
    this.logger?.info("sessions listed", { count: sessions.length });
    return { sessions, nextCursor: response.nextCursor ?? null };
  }

  /**
   * session/load, only when the agent advertised loadSession. Replayed updates
   * arrive before the response and are routed into the store as they come.
   */
  async load(
    sessionId: string,
    options: { readonly mcpServers?: readonly McpServerEntry[] } = {},
  ): Promise<SessionHandle> {
    this.requireFeature("session.load", "session/load");
    if (this.pendingPrompt !== null) {
      throw new PromptInFlightError("cannot load a session while a prompt is in flight");
    }
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new SessionError("session id must be a non-empty string");
    }
    const cwd = this.lastProjectDir ?? this.activeSession?.cwd ?? null;
    if (cwd === null) {
      throw new SessionError(
        "cannot load a session before a project directory is known; create a session first",
      );
    }

    this.loadingSessionId = sessionId;
    try {
      let response: acp.LoadSessionResponse;
      try {
        response = await this.client.request<acp.LoadSessionResponse>(
          acp.methods.agent.session.load,
          { sessionId, cwd, mcpServers: [...(options.mcpServers ?? [])] },
        );
      } catch (error) {
        throw this.sessionFailure(error, "session/load");
      }

      const handle: SessionHandle = {
        sessionId: toSessionId(sessionId),
        cwd,
        createdAt: this.now(),
        modes: mapModes(response.modes),
        configOptions: mapConfigOptions(response.configOptions),
        ...workspaceTrustOf(response),
        resumed: true,
      };
      this.activeSession = handle;
      this.lastProjectDir = cwd;
      this.store.setSessionInfo(handle.sessionId, cwd, null);
      this.logger?.info("session loaded", { sessionId, cwd });
      return handle;
    } finally {
      this.loadingSessionId = null;
    }
  }

  /**
   * session/fork at a message boundary, only when the agent advertised
   * `sessionCapabilities.fork`. The forked session becomes active here;
   * callers that forked from a parent connection close the parent there.
   */
  async fork(
    sessionId: string,
    messageId: string,
    options: { readonly mcpServers?: readonly McpServerEntry[] } = {},
  ): Promise<SessionHandle> {
    this.requireFeature("session.fork", "session/fork");
    if (this.pendingPrompt !== null) {
      throw new PromptInFlightError("cannot fork while a prompt is in flight");
    }
    if (messageId.length === 0) {
      throw new SessionError("fork requires a message id");
    }
    const cwd = this.lastProjectDir ?? this.activeSession?.cwd ?? null;
    if (cwd === null) {
      throw new SessionError(
        "cannot fork before a project directory is known; create a session first",
      );
    }
    // session/fork is UNSTABLE ACP and absent from this SDK's typings;
    // the method literal and response shape are the wire contract.
    interface ForkResponse {
      readonly sessionId: string;
      readonly modes?: acp.SessionModeState | null;
      readonly configOptions?: acp.SessionConfigOption[] | null;
      readonly _meta?: Record<string, unknown> | null;
    }
    let response: ForkResponse;
    try {
      response = await this.client.request<ForkResponse>("session/fork", {
        sessionId,
        messageId,
        // N2: also carry the boundary in `_meta`. Vibe's router drops
        // unknown top-level fields (PVLPM/opencode-vibe-agent wire
        // experience), so agents that read only `_meta` would
        // otherwise fork at the wrong boundary; agents that read the
        // top-level field are unaffected.
        _meta: { messageId },
        cwd,
        mcpServers: [...(options.mcpServers ?? [])],
      });
    } catch (error) {
      throw this.sessionFailure(error, "session/fork");
    }
    const handle: SessionHandle = {
      sessionId: toSessionId(response.sessionId),
      cwd,
      createdAt: this.now(),
      modes: mapModes(response.modes),
      configOptions: mapConfigOptions(response.configOptions),
      ...workspaceTrustOf(response),
      resumed: false,
    };
    this.activeSession = handle;
    this.store.setSessionInfo(handle.sessionId, cwd, null);
    return handle;
  }

  /**
   * Vibe `_rewind/to` extension: truncate the session at a journal message
   * id. `restoreFiles` is always false here - the caller (OpenCode) owns
   * the workspace tree. No capability flag exists for the extension; the
   * caller's runtime floor is the gate, and failures propagate for the
   * caller to fall back from.
   */
  async rewindTo(sessionId: string, messageId: string): Promise<void> {
    if (this.pendingPrompt !== null) {
      throw new PromptInFlightError("cannot rewind while a prompt is in flight");
    }
    if (messageId.length === 0) {
      throw new SessionError("rewind requires a message id");
    }
    await this.client.request(
      "_rewind/to",
      { sessionId, messageId, restoreFiles: false },
      { timeoutMs: this.cancelTimeoutMs + 60_000 },
    );
  }

  /** session/close, only when the agent advertised sessionCapabilities.close. */
  async close(expectedSessionId?: string): Promise<void> {
    this.requireFeature("session.close", "session/close");
    const session = this.activeSession;
    if (session === null) return;
    this.assertSessionId(expectedSessionId);

    if (this.pendingPrompt !== null) {
      this.cancel();
    }
    try {
      await this.client.request<acp.CloseSessionResponse>(
        acp.methods.agent.session.close,
        { sessionId: session.sessionId },
      );
    } catch (error) {
      // The agent already forgot the session, so close is idempotent: -32002 as
      // the spec states, or -32602 as vibe-acp 3.1.2 does (SessionNotFoundError
      // from agent.py:1006-1012). This tolerance is close-only; session/load
      // must still fail on -32602 (an unknown session cannot be resumed).
      if (!isSessionNotFound(error)) {
        throw this.sessionFailure(error, "session/close");
      }
    }

    this.activeSession = null;
    this.listedSessions = this.listedSessions.filter(
      (summary) => summary.sessionId !== session.sessionId,
    );
    // The state store has no per-session clear (T11 API); reset is the
    // documented way to drop the active session before a new one is opened.
    this.store.reset();
    this.logger?.info("session closed", { sessionId: session.sessionId });
  }

  /** cancel if a turn is running, close if advertised, then disconnect. */
  async shutdown(): Promise<void> {
    this.shutdownPromise ??= this.runShutdown();
    return this.shutdownPromise;
  }

  /** The active session id, or a typed failure when no session is open. */
  getSessionId(): SessionId {
    const session = this.activeSession;
    if (session === null) {
      throw new SessionError("no session is active; call newSession() or load() first");
    }
    return session.sessionId;
  }

  private async runShutdown(): Promise<void> {
    try {
      if (this.pendingPrompt !== null) {
        this.cancel();
      }
      if (
        this.activeSession !== null &&
        this.client.supports("session.close")
      ) {
        try {
          await this.close();
        } catch (error) {
          this.logger?.warn("session close during shutdown failed", {
            reason: messageOf(error),
          });
        }
      }
    } finally {
      const unsubscribe = this.unsubscribeUpdates;
      this.unsubscribeUpdates = null;
      unsubscribe?.();
      await this.client.close({ reason: "session-manager-shutdown" });
    }
  }

  private completePrompt(pending: PendingPrompt, response: acp.PromptResponse): void {
    if (pending.settled || pending.timedOut) return;
    const stopReason = normalizeStopReason(response.stopReason);
    const usage = extractPromptUsage(response);
    // cancel() already finalized the turn as cancelled; never double-finish.
    if (!pending.cancelled) {
      this.store.finishTurn(stopReason, usage);
    }
    pending.resolve({
      stopReason: pending.cancelled ? "cancelled" : stopReason,
      ...(usage === null ? {} : { usage }),
      durationMs: this.now() - pending.startedAt,
    });
  }

  private failPrompt(pending: PendingPrompt, error: unknown): void {
    if (pending.settled) return;
    if (pending.cancelled) {
      // The agent failed or the connection dropped after a cancel: the turn is
      // already cancelled in the store, so settle locally instead of surfacing
      // a teardown error to the caller.
      pending.resolve({
        stopReason: "cancelled",
        durationMs: this.now() - pending.startedAt,
      });
      return;
    }
    if (error instanceof PromptIdleTimeoutError) {
      // Silence, not slowness: cancel agent-side so no orphaned generation
      // keeps running, close the store turn (trailing notifications then
      // cannot resurrect it), and ignore the late prompt response via
      // `timedOut`. The caller still sees the timeout failure; provider
      // persistence rules decide how the session recovers.
      pending.timedOut = true;
      this.invokeCancelHooks();
      this.store.cancel();
      this.client.notify(acp.methods.agent.session.cancel, {
        sessionId: pending.sessionId,
      });
      this.logger?.warn("prompt idle timeout; session/cancel sent", {
        sessionId: pending.sessionId,
        reason: error.message,
      });
    }
    const failure = this.sessionFailure(error, "session/prompt");
    this.logger?.warn("prompt failed", {
      sessionId: pending.sessionId,
      reason: failure.message,
    });
    pending.reject(failure);
  }

  private clearPending(pending: PendingPrompt): void {
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    if (this.pendingPrompt === pending) {
      this.pendingPrompt = null;
    }
  }

  private routeUpdate(event: SessionUpdateEvent): void {
    const target = this.loadingSessionId ?? this.activeSession?.sessionId ?? null;
    if (target === null || event.sessionId !== target) {
      this.logger?.debug("ignoring session update for a foreign session", {
        sessionId: event.sessionId,
        activeSessionId: target,
      });
      return;
    }
    this.store.applyUpdate(event.sessionId, event.update);
  }

  private requireFeature(feature: AgentFeature, method: string): void {
    if (!this.client.supports(feature)) {
      throw new CapabilityError(`agent does not advertise ${method}`);
    }
  }

  private assertSessionId(expectedSessionId: string | undefined): void {
    if (expectedSessionId === undefined) return;
    const current = this.getSessionId();
    if (expectedSessionId !== current) {
      throw new SessionError(
        `session mismatch: request targets '${expectedSessionId}' but '${current}' is active`,
      );
    }
  }

  private sessionFailure(error: unknown, operation: string): AppError {
    if (error instanceof AuthRequiredError) {
      return authFailure(error);
    }
    if (error instanceof acp.RequestError) {
      if (isAuthFailure(error)) {
        return authFailure(error);
      }
      if (error.code === -32602 || error.code === -32002) {
        return new SessionError(`${operation} rejected: ${error.message}`, {
          cause: error,
        });
      }
      return new AppError({
        code: "protocol",
        message: `${operation} failed: ${error.message}`,
        cause: error,
      });
    }
    if (error instanceof AppError) {
      return error;
    }
    return new AppError({
      code: "internal",
      message: `${operation} failed: ${messageOf(error)}`,
      cause: error,
    });
  }

  private invokeCancelHooks(): void {
    for (const hook of [...this.cancelHooks]) {
      try {
        hook();
      } catch (error) {
        this.logger?.error("session cancel hook failed", {
          reason: messageOf(error),
        });
      }
    }
  }
}

async function resolveProjectDir(projectDir: string): Promise<string> {
  if (typeof projectDir !== "string" || projectDir.trim() === "") {
    throw new SessionError("project directory must be a non-empty path");
  }
  const absolute = resolve(projectDir);
  try {
    return await realpath(absolute);
  } catch (error) {
    throw new SessionError(`project directory cannot be resolved: ${absolute}`, {
      cause: error,
    });
  }
}

function authFailure(error: unknown): AuthError {
  const detail =
    error instanceof AppError && error.cause instanceof Error
      ? error.cause.message
      : messageOf(error);
  return new AuthError(
    `Agent authentication required: ${detail} ${AUTH_SETUP_HINT}`,
    { cause: error },
  );
}

function isAuthFailure(error: acp.RequestError): boolean {
  return (
    error.code === -32000 ||
    error.code === -32001 ||
    /missing api key|auth[_ ]?required/i.test(error.message)
  );
}

/**
 * "The agent has no such session", used only by close() to treat teardown as
 * idempotent. -32002 is the spec code; vibe-acp 3.1.2 raises SessionNotFoundError
 * (-32602) for close and load alike, so both codes count here. Load must not use
 * this helper: an unknown id is a real failure there.
 */
function isSessionNotFound(error: unknown): boolean {
  return (
    error instanceof acp.RequestError &&
    (error.code === -32002 || error.code === -32602)
  );
}

function normalizeStopReason(value: unknown): StopReason {
  return typeof value === "string" && STOP_REASONS.has(value)
    ? (value as StopReason)
    : "end_turn";
}

/**
 * Token totals from the prompt response. The stable v1 SDK type carries only
 * `stopReason`, but vibe 3.1.2 sends the unstable `usage` field, so read it
 * defensively: a malformed report is dropped instead of failing a turn that
 * already completed.
 */
function extractPromptUsage(response: acp.PromptResponse): Usage | null {
  const raw: unknown = (response as { readonly usage?: unknown }).usage;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Readonly<Record<string, unknown>>;
  const inputTokens = record["inputTokens"];
  const outputTokens = record["outputTokens"];
  const totalTokens = record["totalTokens"];
  if (
    typeof inputTokens !== "number" ||
    !Number.isFinite(inputTokens) ||
    typeof outputTokens !== "number" ||
    !Number.isFinite(outputTokens)
  ) {
    return null;
  }
  if (totalTokens === undefined || totalTokens === null) {
    return { inputTokens, outputTokens };
  }
  if (typeof totalTokens !== "number" || !Number.isFinite(totalTokens)) {
    return null;
  }
  return { inputTokens, outputTokens, totalTokens };
}

function mapModes(
  modes: acp.SessionModeState | null | undefined,
): readonly SessionMode[] | null {
  if (modes === null || modes === undefined) return null;
  return (modes.availableModes ?? []).map((mode) => ({
    id: mode.id,
    name: mode.name,
    ...(typeof mode.description === "string"
      ? { description: mode.description }
      : {}),
  }));
}

/**
 * `_meta.workspace_trust.status` of a session/new or session/load answer,
 * kept only when it is exactly one of the three ACP words. Anything else
 * (absent, malformed, unknown word) yields no field: consumers must treat a
 * missing trust as "not proven trusted", never as trusted.
 */
function workspaceTrustOf(response: unknown): { readonly workspaceTrust?: WorkspaceTrust } {
  if (typeof response !== "object" || response === null) return {};
  const meta = (response as { readonly _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) return {};
  const trust = (meta as { readonly workspace_trust?: unknown }).workspace_trust;
  if (typeof trust !== "object" || trust === null) return {};
  const status = (trust as { readonly status?: unknown }).status;
  if (status === "trusted" || status === "session" || status === "untrusted") {
    return { workspaceTrust: status };
  }
  return {};
}

/** Bounds for advertised select choices kept on the session handle. */
const MAX_CONFIG_CHOICES = 256;
const MAX_CONFIG_CHOICE_VALUE_CHARS = 512;
const MAX_CONFIG_CHOICE_NAME_CHARS = 256;

function mapConfigOptions(
  options: readonly acp.SessionConfigOption[] | null | undefined,
): readonly ConfigOption[] | null {
  if (options === null || options === undefined) return null;
  return options.map((option) => {
    const category = (option as { readonly category?: unknown }).category;
    const mapped: ConfigOption = {
      id: option.id,
      name: option.name,
      type: option.type,
      value: option.currentValue,
      ...(typeof category === "string" && category.length > 0 && category.length <= 100
        ? { category }
        : {}),
    };
    if (option.type === "select") {
      return { ...mapped, options: mapConfigChoices(option.options) };
    }
    return mapped;
  });
}

/**
 * Flattens a select option's advertised choices (flat or grouped) into a
 * bounded list. Values are kept verbatim (an over-long value is skipped, never
 * truncated, so equality against a requested value stays exact); labels are
 * display text and are capped.
 */
/** Bounds for `_meta.thinking_levels` kept on a choice. */
const MAX_THINKING_LEVELS = 32;
const MAX_THINKING_LEVEL_CHARS = 64;

function thinkingLevelsOf(entry: unknown): readonly string[] | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const meta = (entry as { readonly _meta?: unknown })._meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  const levels = (meta as { readonly thinking_levels?: unknown }).thinking_levels;
  if (!Array.isArray(levels)) return undefined;
  const kept = levels.filter(
    (level): level is string =>
      typeof level === "string" && level.length > 0 && level.length <= MAX_THINKING_LEVEL_CHARS,
  );
  return kept.length === 0 ? undefined : kept.slice(0, MAX_THINKING_LEVELS);
}

function mapConfigChoices(
  options: acp.SessionConfigSelectOptions,
): readonly ConfigOptionChoice[] {
  const choices: ConfigOptionChoice[] = [];
  const push = (value: unknown, name: unknown, entry: unknown): void => {
    if (choices.length >= MAX_CONFIG_CHOICES) return;
    if (typeof value !== "string" || value.length === 0) return;
    if (value.length > MAX_CONFIG_CHOICE_VALUE_CHARS) return;
    const thinkingLevels = thinkingLevelsOf(entry);
    choices.push({
      value,
      name:
        typeof name === "string" && name.length > 0
          ? name.slice(0, MAX_CONFIG_CHOICE_NAME_CHARS)
          : value,
      ...(thinkingLevels === undefined ? {} : { thinkingLevels }),
    });
  };
  for (const entry of options) {
    if (choices.length >= MAX_CONFIG_CHOICES) break;
    const record = entry as { value?: unknown; options?: unknown };
    if (Array.isArray(record.options)) {
      for (const child of record.options) {
        const childRecord = child as { value?: unknown; name?: unknown; options?: unknown };
        push(childRecord.value, childRecord.name, child);
      }
    } else {
      push(record.value, (entry as { name?: unknown }).name, entry);
    }
  }
  return choices;
}

function mapSessionInfo(info: acp.SessionInfo): SessionSummary {
  return {
    sessionId: toSessionId(info.sessionId),
    cwd: info.cwd,
    title: typeof info.title === "string" ? info.title : null,
    updatedAt: parseTimestamp(info.updatedAt),
  };
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
