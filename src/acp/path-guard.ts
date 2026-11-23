/**
 * Project-root jail for agent-initiated filesystem and terminal access
 * (docs/architecture.md 9.1, docs/acp-compatibility.md 3).
 *
 * Every request is resolved against the configured roots and then re-checked
 * after `realpath`, so neither `..` traversal nor a symlink that points outside
 * the root can reach a file beyond the jail. Relative paths are accepted as
 * root-relative for defensive compatibility; the spec sends absolute paths.
 *
 * Errors are JSON-RPC `-32602` (invalid params) because the agent sent a path
 * we will not serve. Hidden files are not special: the jail is path-based.
 */

import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, posix, resolve } from "node:path";
import { PathEscapeError } from "../core/errors.js";
import { RequestError } from "@agentclientprotocol/sdk";

/** Invalid params, matching the ACP error table for rejected file requests. */
export const INVALID_PARAMS = -32602;
/** Resource not found, used for unknown terminals. */
export const RESOURCE_NOT_FOUND = -32002;

export const PATH_OUTSIDE_ROOT_MESSAGE = "path outside project root";
export const FILE_NOT_FOUND_MESSAGE = "file not found";
export const DIRECTORY_NOT_SUPPORTED_MESSAGE = "path is a directory";
export const INVALID_PATH_MESSAGE = "invalid path";

export interface RootSet {
  /** Absolute, realpath-resolved roots. */
  readonly roots: readonly string[];
  /** False on win32/darwin; those filesystems compare case-insensitively. */
  readonly caseSensitive: boolean;
}

export interface BuildRootSetInput {
  readonly cwd: string;
  readonly additionalDirectories?: readonly string[];
}

export interface BuildRootSetOptions {
  readonly platform?: NodeJS.Platform;
}

/**
 * Resolves every root to its real path. Roots are configuration, so a missing
 * root is a local error (not a protocol error).
 */
export async function buildRootSet(
  input: BuildRootSetInput,
  options: BuildRootSetOptions = {},
): Promise<RootSet> {
  const candidates = [input.cwd, ...(input.additionalDirectories ?? [])];
  const roots: string[] = [];
  for (const candidate of candidates) {
    if (candidate.length === 0 || candidate.includes("\0") || !isAbsolute(candidate)) {
      throw new PathEscapeError(`project root must be an absolute path: ${candidate}`);
    }
    try {
      roots.push(await realpath(candidate));
    } catch (error) {
      throw new PathEscapeError(`cannot resolve project root ${candidate}`, { cause: error });
    }
  }
  const platform = options.platform ?? process.platform;
  return {
    roots,
    caseSensitive: platform !== "win32" && platform !== "darwin",
  };
}

/**
 * Normalizes a path for containment comparison: Windows separators become
 * forward slashes, dot segments are collapsed, trailing separators are
 * dropped, and case is folded when the platform is case-insensitive.
 */
export function normalizePathForCompare(input: string, caseSensitive: boolean): string {
  let value = input.replace(/\\/g, "/");
  value = value.replace(/\/{2,}/g, "/");
  value = posix.normalize(value);
  if (value.length > 1) value = value.replace(/\/+$/, "");
  // posix.normalize turns "C:/" into "C:/"; drop the separator so prefixing works.
  if (/^[A-Za-z]:$/.test(value.slice(0, 2)) && value.length === 3) value = value.slice(0, 2);
  return caseSensitive ? value : value.toLowerCase();
}

/**
 * True when `candidate` is `root` itself or below it. Pure and platform-aware
 * so Windows-style separators and case folding are unit-testable on Linux.
 */
export function isPathInside(
  root: string,
  candidate: string,
  caseSensitive: boolean,
): boolean {
  const normalizedRoot = normalizePathForCompare(root, caseSensitive);
  const normalizedCandidate = normalizePathForCompare(candidate, caseSensitive);
  if (normalizedCandidate === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
  return normalizedCandidate.startsWith(prefix);
}

/**
 * Resolves a path the agent wants to read and proves it stays inside a root.
 * Throws `RequestError(-32602)` for traversal, symlink escapes and missing
 * files; callers do the file I/O afterwards.
 */
export async function assertReadable(rootSet: RootSet, requestedPath: string): Promise<string> {
  return resolveRequestedPath(rootSet, requestedPath, "read");
}

/**
 * Resolves a path the agent wants to write. A missing file is allowed as long
 * as its parent directory already exists inside a root; directories are never
 * created here.
 */
export async function assertWritable(rootSet: RootSet, requestedPath: string): Promise<string> {
  return resolveRequestedPath(rootSet, requestedPath, "write");
}

/** Validates a terminal working directory: it must exist and be a directory. */
export async function assertDirectoryInside(
  rootSet: RootSet,
  requestedPath: string,
): Promise<string> {
  const resolved = await resolveRequestedPath(rootSet, requestedPath, "read");
  const info = await stat(resolved).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw new RequestError(INVALID_PARAMS, `${INVALID_PATH_MESSAGE}: not a directory`);
  }
  return resolved;
}

/** Resolves a directory without requiring it to exist (used for write parents). */
async function resolveRequestedPath(
  rootSet: RootSet,
  requestedPath: string,
  mode: "read" | "write",
): Promise<string> {
  if (requestedPath.length === 0 || requestedPath.includes("\0")) {
    throw new RequestError(INVALID_PARAMS, INVALID_PATH_MESSAGE);
  }

  let containedLexically = false;
  for (const root of rootSet.roots) {
    const candidate = resolve(root, requestedPath);
    if (!isPathInside(root, candidate, rootSet.caseSensitive)) continue;
    containedLexically = true;

    let resolved: string;
    try {
      resolved = mode === "read" ? await realpath(candidate) : await resolveWriteTarget(candidate);
    } catch (error) {
      if (isNotFound(error)) continue;
      throw new RequestError(INVALID_PARAMS, `${INVALID_PATH_MESSAGE}: cannot resolve path`);
    }

    if (isPathInside(root, resolved, rootSet.caseSensitive)) return resolved;
    // A symlink inside the root resolved outside it: never fall through.
    throw new RequestError(INVALID_PARAMS, PATH_OUTSIDE_ROOT_MESSAGE);
  }

  if (containedLexically) throw new RequestError(INVALID_PARAMS, FILE_NOT_FOUND_MESSAGE);
  throw new RequestError(INVALID_PARAMS, PATH_OUTSIDE_ROOT_MESSAGE);
}

/**
 * Existing file: its real path (rejects a symlink to outside). Missing file:
 * the real parent directory plus the basename, so a symlinked parent is caught
 * and missing directories stay missing.
 */
async function resolveWriteTarget(candidate: string): Promise<string> {
  const parent = dirname(candidate);
  const realParent = await realpath(parent);
  try {
    return await realpath(candidate);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return resolve(realParent, basename(candidate));
  }
}

function isNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
