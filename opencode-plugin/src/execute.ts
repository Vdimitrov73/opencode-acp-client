/**
 * The `delegate_to_mistral_vibe` execute body (architecture.md section 4).
 *
 * Locked shape: the concurrency slot is acquired IMMEDIATELY BEFORE the try and
 * `createVibeAgent` runs INSIDE it, so a discovery/spawn/initialize failure can
 * never hold the slot. Cleanup happens only in the `finally`:
 * `dispose()` (bounded, idempotent, reaps the subprocess) then the slot.
 *
 * This module is the W4 scaffold: the permission bridge (allow_once-only, fail
 * closed on unknown kinds), the throttled `{status}` progress emitter, the
 * execution/permission timer split and the structured report all arrive in W5.
 * The stubs below are already fail-closed and already never leak the slot.
 */

import { Error as ToolError } from "@opencode/plugin/promise/tool";
import type { Result, ToolContext } from "@opencode/plugin/promise/tool";
import {
  createVibeAgent,
  type PromptResult,
  type VibeAgent,
} from "opencode-acp-client/vibe";
import { resolveSessionCwd, type SessionLocationSource } from "./cwd.js";
import type { Semaphore } from "./semaphore.js";

/** Lowest accepted `input.timeoutMs` (matches the tool input schema). */
export const MIN_TIMEOUT_MS = 1_000;
/** Highest accepted `input.timeoutMs` (matches the tool input schema). */
export const MAX_TIMEOUT_MS = 3_600_000;
/** Locked default permission wait; never counted against the execution cap. */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;

export type DelegateStatus = "completed" | "cancelled" | "failed";

export interface DelegateInput {
  /** Complete task description for Mistral Vibe. */
  readonly task: string;
  /** Optional session-workspace subdirectory; validated by resolveSessionCwd. */
  readonly cwd?: string;
  /** Optional execution cap in ms; armed by the W5 execution timer. */
  readonly timeoutMs?: number;
}

export interface ExecuteDeps {
  /** Plugin context, narrowed to the session lookup. */
  readonly ctx: SessionLocationSource;
  readonly semaphore: Semaphore;
  /**
   * Registers the invocation's process manager with the setup-level exit reap
   * guard and returns its own removal closure.
   */
  readonly trackProcessManager: (
    manager: VibeAgent["processManager"],
  ) => () => void;
}

/**
 * Builds the tool execute callback. `input` is `unknown` because the declared
 * input is a plain JSON Schema, so this function is the single validation
 * boundary (schema violations that reach here still fail closed).
 */
export function createExecute(
  deps: ExecuteDeps,
): (input: unknown, context: ToolContext) => Promise<Result> {
  return async (input, context) => {
    const parsed = parseInput(input);
    const cwd = await resolveSessionCwd(deps.ctx, context, parsed.cwd);

    const release = await deps.semaphore.acquire();
    let agent: VibeAgent | undefined;
    let untrack: (() => void) | undefined;
    try {
      agent = await createVibeAgent({
        projectDir: cwd,
        permissionTimeoutMs: DEFAULT_PERMISSION_TIMEOUT_MS,
        // W5 replaces both stubs. Denying every request is the fail-closed
        // default: nothing is ever auto-approved, and the ACP answer is
        // `cancelled` (a deny on the Vibe side).
        permissionHandler: async () => ({ kind: "deny" }),
        onEvent: () => undefined,
        onDisconnect: () => undefined,
      });
      untrack = deps.trackProcessManager(agent.processManager);
      await agent.createSession();
      const result = await agent.runTask(parsed.task, { signal: context.signal });
      const status = resultStatus(result, context.signal.aborted);
      return { content: formatResult(cwd, result, status), metadata: { status } };
    } catch (error) {
      // A denied permission, a refused prompt, a connection loss or a timeout
      // all land here; the report keeps the status and the reason visible while
      // the finally below still reaps the subprocess.
      const status: DelegateStatus = context.signal.aborted ? "cancelled" : "failed";
      return { content: formatFailure(cwd, error), metadata: { status } };
    } finally {
      await disposeAgent(agent);
      untrack?.();
      release();
    }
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
  return {
    task,
    ...(cwd === undefined ? {} : { cwd }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function resultStatus(result: PromptResult, aborted: boolean): DelegateStatus {
  if (aborted || result.stopReason === "cancelled") return "cancelled";
  return "completed";
}

/** Placeholder report; W5 replaces it with the structured result formatter. */
function formatResult(cwd: string, result: PromptResult, status: DelegateStatus): string {
  return [
    `Mistral Vibe status: ${status}`,
    `cwd: ${cwd}`,
    `stop reason: ${result.stopReason}`,
    `duration: ${result.durationMs} ms`,
  ].join("\n");
}

/** Placeholder failure report; W5 replaces it with the structured formatter. */
function formatFailure(cwd: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return [`Mistral Vibe status: failed`, `cwd: ${cwd}`, `reason: ${message}`].join("\n");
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
