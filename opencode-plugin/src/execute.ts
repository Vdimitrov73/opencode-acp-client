/**
 * The `delegate_to_mistral_vibe` execute body (architecture.md sections 4, 8).
 *
 * Locked shape: the concurrency slot is acquired IMMEDIATELY BEFORE the try and
 * `createVibeAgent` runs INSIDE it, so a discovery/spawn/initialize failure can
 * never hold the slot. Per-invocation cleanup happens ONLY in the `finally`:
 * `dispose()` (bounded, idempotent, reaps the subprocess) then the slot.
 *
 * Two clocks run here (architecture.md section 8):
 *
 * - execution cap (`input.timeoutMs`, default 600 s): a timer that aborts an
 *   internal AbortController linked to `context.signal`; the facade turns that
 *   abort into `session/cancel` + `cancelAllPending`;
 * - permission wait (default 300 s, unref'd, in permission-bridge.ts): while an
 *   assert is pending the execution timer is PAUSED and resumed afterwards, so
 *   a user deciding never burns the execution budget.
 *
 * The result status comes from the ACP prompt result and the timers, never from
 * a process exit code.
 */

import { Error as ToolError } from "@opencode/plugin/promise/tool";
import type { Result, ToolContext } from "@opencode/plugin/promise/tool";
import {
  createVibeAgent,
  MAX_MODEL_ALIAS_CHARS,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import {
  createInvocationActivity,
  type ActivityPublisherSink,
  type InvocationActivity,
  type InvocationTerminalOutcome,
} from "./activity/session.js";
import type { ActivityStore } from "./activity/store.js";
import { resolveSessionCwd, type SessionLocationSource } from "./cwd.js";
import {
  createPermissionBridge,
  DEFAULT_PERMISSION_TIMEOUT_MS,
  type AssertInput,
} from "./permission-bridge.js";
import { createProgressReporter } from "./progress.js";
import {
  createRunLog,
  formatFailure,
  formatResult,
  type DelegateStatus,
  type FormattedResult,
  type RunLog,
} from "./result.js";
import type { Semaphore } from "./semaphore.js";
import { nodeTimers, type Timers } from "./timers.js";

/** Lowest accepted `input.timeoutMs` (matches the tool input schema). */
export const MIN_TIMEOUT_MS = 1_000;
/** Highest accepted `input.timeoutMs` (matches the tool input schema). */
export const MAX_TIMEOUT_MS = 3_600_000;
/** Locked default execution cap; paused while a permission is pending. */
export const DEFAULT_EXECUTION_TIMEOUT_MS = 600_000;

export type { DelegateStatus };

export interface DelegateInput {
  /** Complete task description for Mistral Vibe. */
  readonly task: string;
  /** Optional session-workspace subdirectory; validated by resolveSessionCwd. */
  readonly cwd?: string;
  /** Optional execution cap in ms; overrides the default. */
  readonly timeoutMs?: number;
  /**
   * Optional Vibe model alias, selected via session/set_config_option after
   * session creation and before the prompt. Omitted uses Vibe's default.
   */
  readonly model?: string;
}

/** The asserted permission subset of the plugin context (method syntax). */
export interface ExecutePermissionSource {
  readonly permission: {
    assert(input: AssertInput): Promise<void>;
  };
}

export interface ExecuteDeps {
  /** Plugin context, narrowed to the session lookup and permission asserts. */
  readonly ctx: SessionLocationSource & ExecutePermissionSource;
  readonly semaphore: Semaphore;
  /**
   * Registers the invocation's process manager with the setup-level exit reap
   * guard and returns its own removal closure.
   */
  readonly trackProcessManager: (
    manager: VibeAgent["processManager"],
  ) => () => void;
  /**
   * The setup-level activity server, when activity publishing is wired. Absent
   * (every pre-existing caller, most unit tests) means no `onActivity` sink is
   * offered to the facade at all.
   */
  readonly activity?: {
    readonly store: ActivityStore;
    readonly publisher: ActivityPublisherSink;
  };
  /** Injected facade factory (tests drive the real execute path this way). */
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly timers?: Timers;
  readonly now?: () => number;
  /** Default execution cap when `input.timeoutMs` is absent. */
  readonly executionTimeoutMs?: number;
  /** Default permission wait handed to the facade and the bridge. */
  readonly permissionTimeoutMs?: number;
}

/**
 * Builds the tool execute callback. `input` is `unknown` because the declared
 * input is a plain JSON Schema, so this function is the single validation
 * boundary (schema violations that reach here still fail closed).
 */
export function createExecute(
  deps: ExecuteDeps,
): (input: unknown, context: ToolContext) => Promise<Result> {
  const createAgent = deps.createAgent ?? createVibeAgent;
  const timers = deps.timers ?? nodeTimers;
  const now = deps.now ?? ((): number => Date.now());
  const permissionTimeoutMs =
    deps.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
  const defaultExecutionTimeoutMs =
    deps.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS;

  return async (input, context) => {
    const parsed = parseInput(input);
    const cwd = await resolveSessionCwd(deps.ctx, context, parsed.cwd);

    const release = await deps.semaphore.acquire();
    let agent: VibeAgent | undefined;
    let selectedModel: string | null = null;
    let untrack: (() => void) | undefined;
    const executionTimeoutMs = parsed.timeoutMs ?? defaultExecutionTimeoutMs;
    const runLog: RunLog = createRunLog();
    const progress = createProgressReporter(context, {
      ...(deps.timers === undefined ? {} : { timers: deps.timers }),
      now,
    });
    // Additive: onEvent still feeds runLog/progress exactly as before, while
    // activity events take the sanitize -> store -> publisher -> RPC path.
    const activity =
      deps.activity === undefined
        ? null
        : createActivity(deps.activity, context.sessionID, now);
    let terminal: InvocationTerminalOutcome | null = null;
    // context.signal is the user's stop; the controller adds the execution cap
    // and is what both runTask and a pending assert observe.
    const controller = new AbortController();
    const linkAbort = (): void => {
      controller.abort();
    };
    if (context.signal.aborted) controller.abort();
    else context.signal.addEventListener("abort", linkAbort, { once: true });
    // Registered before the facade's own cancel listener, so the live status is
    // already `cancelling` when the terminal `cancelled` event is mapped.
    const markCancelling = (): void => {
      activity?.cancelling();
    };
    if (activity !== null) {
      if (controller.signal.aborted) markCancelling();
      else controller.signal.addEventListener("abort", markCancelling, { once: true });
    }

    let pendingPermissions = 0;
    const executionBudget = createExecutionBudget({
      timeoutMs: executionTimeoutMs,
      timers,
      now,
      onTimeout: () => {
        controller.abort();
      },
    });
    const bridge = createPermissionBridge({
      assert: (assertInput) => deps.ctx.permission.assert(assertInput),
      context: {
        sessionID: context.sessionID,
        agent: context.agent,
        messageID: context.messageID,
        id: context.id,
      },
      signal: controller.signal,
      timeoutMs: permissionTimeoutMs,
      timers,
      onPending: (request) => {
        pendingPermissions += 1;
        if (pendingPermissions === 1) executionBudget.pause();
        progress.note("permission", `waiting for approval: ${request.toolCall.title}`);
      },
      onSettled: () => {
        pendingPermissions = Math.max(0, pendingPermissions - 1);
        if (pendingPermissions === 0) executionBudget.resume();
      },
    });

    try {
      progress.note("start", `starting Mistral Vibe in ${cwd}`);
      agent = await createAgent({
        projectDir: cwd,
        // No client fs/terminal in plugin mode: Vibe keeps its native tools,
        // so every operation is an ACP permission request OpenCode decides.
        handlers: { fs: false, terminal: false },
        permissionTimeoutMs,
        permissionHandler: bridge,
        onEvent: (event) => {
          runLog.onEvent(event);
          progress.emitProgress(event);
        },
        onDisconnect: () => undefined,
        ...(activity === null ? {} : { onActivity: activity.onActivity }),
      });
      untrack = deps.trackProcessManager(agent.processManager);
      const session = await agent.createSession();
      progress.note("session", `Vibe session ${session.sessionId} ready`);
      // Per-call model selection happens before the prompt (and before the
      // execution cap arms): an unknown alias fails here, spending no turn.
      if (parsed.model !== undefined) {
        const selected = await agent.setModel(parsed.model);
        selectedModel = String(selected.value);
        progress.note("session", `Vibe model ${selectedModel} selected`);
      }
      // The cap covers the prompt turn; spawn/initialize/session are already
      // bounded by the core startup (30 s) and ACP request (120 s) timeouts.
      executionBudget.start();
      const result = await agent.runTask(parsed.task, { signal: controller.signal });
      const formatted = formatResult(result, {
        cwd,
        vibeVersion: versionOf(agent),
        model: selectedModel,
        observed: runLog.snapshot(),
        aborted: context.signal.aborted,
        timedOutMs: executionBudget.fired ? executionTimeoutMs : null,
      });
      progress.finish(formatted.metadata.status);
      terminal = resultOutcome(formatted.metadata.status, result.stopReason);
      return toToolResult(formatted);
    } catch (error) {
      // A denied permission, a refused prompt, a connection loss, an abort or a
      // timeout all land here; the finally below still reaps the subprocess.
      const formatted = formatFailure(error, {
        cwd,
        vibeVersion: agent === undefined ? null : versionOf(agent),
        model: selectedModel,
        observed: runLog.snapshot(),
        cancelled: context.signal.aborted,
        timedOutMs: executionBudget.fired ? executionTimeoutMs : null,
      });
      progress.finish(formatted.metadata.status);
      terminal = failureOutcome(formatted.metadata.status, error);
      return toToolResult(formatted);
    } finally {
      executionBudget.clear();
      context.signal.removeEventListener("abort", linkAbort);
      controller.signal.removeEventListener("abort", markCancelling);
      // The terminal event closes the store record before the subprocess is
      // reaped (its process_exited then lands in a closed record and is dropped).
      finishActivity(activity, terminal);
      await disposeAgent(agent);
      disposeActivity(activity);
      untrack?.();
      release();
    }
  };
}

function toToolResult(formatted: FormattedResult): Result {
  return { content: formatted.content, metadata: { ...formatted.metadata } };
}

/**
 * Activity is display-only: a construction fault must never cost the
 * delegation, and it must never leak the concurrency slot (this runs after the
 * slot is acquired and before the `try`).
 */
function createActivity(
  deps: { readonly store: ActivityStore; readonly publisher: ActivityPublisherSink },
  opencodeSessionID: string,
  now: () => number,
): InvocationActivity | null {
  try {
    return createInvocationActivity({
      store: deps.store,
      publisher: deps.publisher,
      opencodeSessionID,
      now,
    });
  } catch {
    return null;
  }
}

/** Terminal outcome from the prompt result (the facade may have emitted one). */function resultOutcome(
  status: DelegateStatus,
  stopReason: string,
): InvocationTerminalOutcome {
  if (status === "completed") return { status, stopReason };
  if (status === "cancelled") return { status };
  return { status: "failed", message: `stop reason: ${stopReason}` };
}

/** Terminal outcome from a failed invocation; a caller abort is a cancellation. */
function failureOutcome(
  status: DelegateStatus,
  error: unknown,
): InvocationTerminalOutcome {
  return status === "cancelled"
    ? { status: "cancelled" }
    : { status: "failed", message: messageText(error) };
}

function messageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Publishing is best effort: a thrown store/publisher fault must never change
 * the tool result or skip teardown (emit rejections are already caught inside
 * the publisher).
 */
function finishActivity(
  activity: InvocationActivity | null,
  outcome: InvocationTerminalOutcome | null,
): void {
  if (activity === null || outcome === null) return;
  try {
    activity.finish(outcome);
  } catch {
    // Activity is display-only; the delegation result stands regardless.
  }
}

/** Per-invocation teardown; a fault here must not skip the slot release. */
function disposeActivity(activity: InvocationActivity | null): void {
  if (activity === null) return;
  try {
    activity.dispose();
  } catch {
    // Same rule as finishActivity: the finally still reaps and releases.
  }
}

function versionOf(agent: VibeAgent): string | null {
  const info = agent.ledger.agentInfo;
  const version = `${info.name} ${info.version}`.trim();
  return version.length === 0 ? null : version;
}

interface ExecutionBudgetOptions {
  readonly timeoutMs: number;
  readonly timers: Timers;
  readonly now: () => number;
  readonly onTimeout: () => void;
}

interface ExecutionBudget {
  /** Arms the cap for the prompt turn; idempotent, no-op once cleared. */
  start(): void;
  /** Stops the countdown; the remaining budget is kept. */
  pause(): void;
  /** Restarts the countdown with the remaining budget. */
  resume(): void;
  /** Permanent stop (invocation finished). */
  clear(): void;
  /** True once the cap actually expired. */
  readonly fired: boolean;
}

/**
 * One execution cap with pause/resume, so permission wait time is excluded.
 * It is armed only for the prompt turn (`start`), never for spawn/initialize.
 * `pause`/`resume`/`start` are idempotent; a fired cap never re-arms.
 */
function createExecutionBudget(options: ExecutionBudgetOptions): ExecutionBudget {
  let remaining = Math.max(0, options.timeoutMs);
  let startedAt = 0;
  let handle: unknown = null;
  let started = false;
  let paused = false;
  let finished = false;
  let fired = false;

  const arm = (): void => {
    startedAt = options.now();
    handle = options.timers.set(() => {
      handle = null;
      if (finished) return;
      fired = true;
      finished = true;
      options.onTimeout();
    }, remaining);
  };

  const stopHandle = (): void => {
    if (handle === null) return;
    options.timers.clear(handle);
    handle = null;
  };

  return {
    start(): void {
      if (started || finished) return;
      started = true;
      arm();
    },
    pause(): void {
      if (!started || finished || paused) return;
      paused = true;
      stopHandle();
      remaining = Math.max(0, remaining - Math.max(0, options.now() - startedAt));
    },
    resume(): void {
      if (!started || finished || !paused) return;
      paused = false;
      arm();
    },
    clear(): void {
      finished = true;
      stopHandle();
    },
    get fired(): boolean {
      return fired;
    },
  };
}

function parseInput(input: unknown): DelegateInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ToolError({
      message: "delegate_to_mistral_vibe expects an object input",
    });
  }
  const record = input as Record<string, unknown>;
  const task = record["task"];
  if (typeof task !== "string" || task.trim().length === 0) {
    throw new ToolError({
      message: "delegate_to_mistral_vibe requires a non-empty 'task' string",
    });
  }
  const cwd = record["cwd"];
  if (cwd !== undefined && typeof cwd !== "string") {
    throw new ToolError({ message: "delegate_to_mistral_vibe 'cwd' must be a string" });
  }
  const timeoutMs = record["timeoutMs"];
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < MIN_TIMEOUT_MS ||
      timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new ToolError({
      message: `delegate_to_mistral_vibe 'timeoutMs' must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
    });
  }
  const model = record["model"];
  if (
    model !== undefined &&
    (typeof model !== "string" ||
      model.trim().length === 0 ||
      model.length > MAX_MODEL_ALIAS_CHARS ||
      /[\u0000-\u001f\u007f]/.test(model))
  ) {
    throw new ToolError({
      message:
        `delegate_to_mistral_vibe 'model' must be a non-empty string of at ` +
        `most ${MAX_MODEL_ALIAS_CHARS} characters without control characters`,
    });
  }
  return {
    task,
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(model === undefined ? {} : { model }),
  };
}

/**
 * `dispose()` is bounded and idempotent, but the slot must never depend on it:
 * a throwing teardown would otherwise leak the only slot at concurrency 1.
 */
async function disposeAgent(agent: VibeAgent | undefined): Promise<void> {
  if (agent === undefined) return;
  try {
    await agent.dispose();
  } catch {
    // Nothing left to reap: the facade already ran its bounded kill ladder.
  }
}
