/**
 * Session working-directory resolution (architecture.md section 5).
 *
 * `Tool.Context` in @opencode/plugin@2.4.1 has NO directory/worktree field, so
 * the only authoritative workspace is the session's own
 * `location.directory`. The plugin-instance location (proven live to differ
 * from the session's) is never consulted here.
 *
 * Every candidate is validated (non-empty, no NUL, absolute, existing
 * directory), realpath-resolved and then re-checked for containment, so a
 * symlink that points outside the session workspace is rejected. Failures throw
 * `Tool.Error`, i.e. fail closed.
 */

import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { Error as ToolError } from "@opencode/plugin/promise/tool";

/** The subset of the plugin context this module needs. */
export interface SessionLocationSource {
  readonly session: {
    get(input: { readonly sessionID: string }): Promise<{
      readonly location: { readonly directory: string };
    }>;
  };
}

/** The subset of the tool context this module needs. */
export interface SessionReference {
  readonly sessionID: string;
}

const INVALID_CWD = "invalid working directory";

/**
 * Returns the realpath of the session workspace, or of `inputCwd` when it is
 * supplied and stays inside that workspace.
 */
export async function resolveSessionCwd(
  ctx: SessionLocationSource,
  context: SessionReference,
  inputCwd?: string,
): Promise<string> {
  let sessionDirectory: string;
  try {
    const session = await ctx.session.get({ sessionID: context.sessionID });
    sessionDirectory = session.location.directory;
  } catch (error) {
    // No fallback to the plugin-instance location: a guessed workspace is
    // worse than a clear failure.
    throw new ToolError({
      message: `cannot read the session location: ${messageOf(error)}`,
    });
  }

  const root = await requireDirectory(sessionDirectory, "session directory");
  if (inputCwd === undefined) return root;

  if (inputCwd.length === 0 || inputCwd.includes("\0")) {
    throw new ToolError({ message: `${INVALID_CWD}: empty or contains a NUL byte` });
  }
  // Relative input is resolved against the session workspace, which is what
  // "optional subdirectory" means; an absolute input must already be inside.
  const lexical = resolve(root, inputCwd);
  if (!isInside(root, lexical)) {
    throw new ToolError({
      message: `${INVALID_CWD}: ${inputCwd} is outside the session workspace`,
    });
  }

  const real = await requireDirectory(lexical, "input cwd");
  if (!isInside(root, real)) {
    // A symlink inside the workspace that resolves outside it: never follow it.
    throw new ToolError({
      message: `${INVALID_CWD}: ${inputCwd} resolves outside the session workspace`,
    });
  }
  return real;
}

async function requireDirectory(candidate: string, label: string): Promise<string> {
  if (candidate.length === 0 || candidate.includes("\0")) {
    throw new ToolError({ message: `${INVALID_CWD}: ${label} is empty or contains a NUL byte` });
  }
  if (!isAbsolute(candidate)) {
    throw new ToolError({ message: `${INVALID_CWD}: ${label} must be absolute: ${candidate}` });
  }
  let info;
  try {
    info = await stat(candidate);
  } catch (error) {
    throw new ToolError({
      message: `${INVALID_CWD}: ${label} does not exist: ${candidate} (${messageOf(error)})`,
    });
  }
  if (!info.isDirectory()) {
    throw new ToolError({ message: `${INVALID_CWD}: ${label} is not a directory: ${candidate}` });
  }
  try {
    return await realpath(candidate);
  } catch (error) {
    throw new ToolError({
      message: `${INVALID_CWD}: cannot resolve ${label}: ${candidate} (${messageOf(error)})`,
    });
  }
}

/**
 * Containment rule of `src/acp/path-guard.ts` (isPathInside). The core path
 * guard is not part of the `opencode-acp-client/vibe` facade surface, so the
 * same rule is repeated here over already-realpath'd paths.
 */
function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
