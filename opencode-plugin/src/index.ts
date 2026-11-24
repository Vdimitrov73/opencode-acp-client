/**
 * opencode-vibe-delegate: OpenCode v2.4.1 server plugin that exposes Mistral
 * Vibe (the official `vibe-acp` harness, ACP v1) as the tool
 * `delegate_to_mistral_vibe`.
 *
 * Contracts: docs/plan/20261124-opencode-vibe-plugin/architecture.md sections
 * 1-2 (loading, locked registration) and 4-5 (execute shape, cwd resolution).
 * The core is consumed only through the facade `opencode-acp-client/vibe`; no
 * ACP logic, model routing or credential handling lives here.
 *
 * Global process handlers: exactly ONE, registered here at setup and removed in
 * the returned cleanup -- `installReapOnlyGuard`, which adds an `exit` listener
 * that SIGKILLs live child trees. No signal handlers, no exit-code mutation.
 */

import { Plugin } from "@opencode/plugin";
import { installReapOnlyGuard } from "opencode-acp-client/vibe";
import { createExecute } from "./execute.js";
import { createSemaphore } from "./semaphore.js";

/** Effective tool id: namespace-less `editor.add({ name })` (proven live). */
const TOOL_NAME = "delegate_to_mistral_vibe";
const PLUGIN_ID = "opencode-vibe-delegate";
/** Strictest safe default when the config entry omits `options.concurrency`. */
const DEFAULT_CONCURRENCY = 1;

/**
 * A ProcessManager owned by one in-flight invocation. The facade deliberately
 * does not export the constructor (one manager per invocation is created by
 * `createVibeAgent`), so the type is taken from the guard's own parameter.
 */
type AgentProcessManager = Parameters<typeof installReapOnlyGuard>[0];

const TOOL_DESCRIPTION =
  "Delegate a task to Mistral Vibe, an independent external coding agent that " +
  "runs through the official vibe-acp executable over ACP v1 (its own " +
  "subprocess and its own ACP session per call). Vibe has its own model, " +
  "configuration, skills, agents and MCP servers, and it does not share this " +
  "model's reasoning or context, so send a complete, self-contained task. It " +
  "operates in the session project directory (or in the optional cwd when that " +
  "stays inside the workspace) and can inspect and modify project files with " +
  "its own tools and run terminal commands, subject to its own permission " +
  "system: every request it makes is surfaced for approval and can only be " +
  "granted one time. Vibe performs the actual work and returns its findings or " +
  "implementation to OpenCode; use it when the task needs real code changes or " +
  "terminal work rather than advice.";

/**
 * Exit-only reap over every manager owned by an in-flight invocation. The guard
 * calls one method, `killAllSync()`, from its single exit listener
 * (src/process/manager.ts installExitGuards), so this adapter is a faithful
 * stand-in for the facade's ProcessManager type.
 */
function createReapTarget(live: Set<AgentProcessManager>): AgentProcessManager {
  return {
    killAllSync: (): number => {
      let killed = 0;
      for (const manager of live) killed += manager.killAllSync();
      return killed;
    },
  } as unknown as AgentProcessManager;
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const liveManagers = new Set<AgentProcessManager>();
    // Registered ONCE, before any tool call can exist; removed in the cleanup.
    const detachGuard = installReapOnlyGuard(createReapTarget(liveManagers));
    // `ctx.options` is the config entry's `options` object, verbatim.
    const semaphore = createSemaphore(
      Number(ctx.options?.concurrency ?? DEFAULT_CONCURRENCY),
    );
    const execute = createExecute({
      ctx,
      semaphore,
      trackProcessManager: (manager) => {
        liveManagers.add(manager);
        return () => {
          liveManagers.delete(manager);
        };
      },
    });

    const registration = await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description: TOOL_DESCRIPTION,
        input: {
          type: "object",
          properties: {
            task: {
              type: "string",
              minLength: 1,
              description:
                "Complete task description for Mistral Vibe; it does not see this conversation.",
            },
            cwd: {
              type: "string",
              description:
                "Optional working directory; must resolve inside the session workspace.",
            },
            timeoutMs: {
              type: "integer",
              minimum: 1_000,
              maximum: 3_600_000,
              description: "Optional max execution duration ms.",
            },
          },
          required: ["task"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute,
      });
    });

    return async () => {
      // Registration disposal is idempotent; the guard removal is last so an
      // in-flight invocation keeps its exit reap until the plugin is unloaded.
      await registration.dispose();
      detachGuard();
    };
  },
});
