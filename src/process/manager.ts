/**
 * ProcessManager: discovery, spawn, teardown and client-crash guards for the
 * vibe-acp subprocess (docs/architecture.md 7.1, 9.2).
 *
 * Invariants upheld here:
 * - spawn takes an absolute executable plus an argument ARRAY; `shell` is
 *   always false, so no command string ever exists;
 * - cwd must already be absolute;
 * - stdout carries protocol bytes only and is never written by this module;
 * - the child env is an allowlist (HOME/PATH and platform shims) plus explicit
 *   caller overrides, never an arbitrary copy of the parent environment;
 * - shutdown is memoized per child and escalates stdin EOF -> group SIGTERM ->
 *   group SIGKILL, then sweeps for surviving tree members.
 */

import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { ConfigError } from "../core/errors.js";
import type { Logger } from "../core/logging.js";
import type {
  DiscoveryResult,
  Platform,
  ProcessHandle,
  ProcessManager as ProcessManagerContract,
  ShutdownOptions,
  ShutdownReport,
  SpawnOptions,
} from "../core/process.js";
import type { Unsubscribe } from "../core/types.js";
import { DEFAULT_EXECUTABLE, discoverExecutable, resolveExecutable } from "./discovery.js";
import { buildChildEnv } from "./env.js";
import { assertPipedChild, ManagedProcess, type ManagedProcessHandle } from "./handle.js";
import { killProcessTree, killProcessTreeSync } from "./kill.js";
import { currentPlatform } from "./platform.js";

export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;

export interface SpawnAgentOptions {
  /** Absolute path to the executable (see discovery.resolveExecutable). */
  readonly executable: string;
  /** Literal arg array only. Never a shell command string. */
  readonly args: readonly string[];
  /** Absolute working directory. */
  readonly cwd: string;
  /** Explicit env overrides merged over the allowlisted parent env. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly startupTimeoutMs?: number;
  /** Log correlation label ("vibe-acp", "fake-agent"). */
  readonly label?: string;
}

export interface ProcessManagerOptions {
  readonly platform?: Platform;
  readonly logger?: Logger;
  readonly startupTimeoutMs?: number;
  /** Defaults to "vibe-acp" (config exePath default). */
  readonly defaultExecutable?: string;
}

export interface ExitGuardOptions {
  /** Prefix for the shutdown reason recorded in logs. */
  readonly reason?: string;
  /** Optional side effect per delivered signal (for example a UI notice). */
  readonly onSignal?: (signal: NodeJS.Signals) => void;
  /**
   * Plugin-safe subset for hosts that own their own lifecycle (the OpenCode
   * plugin): register ONLY the `exit` reap. No SIGINT/SIGTERM/SIGHUP handlers
   * are installed and `process.exitCode` is never assigned.
   */
  readonly reapOnly?: boolean;
}

export class ProcessManager implements ProcessManagerContract {
  readonly platform: Platform;

  private readonly logger: Logger | undefined;
  private readonly startupTimeoutMs: number;
  private readonly defaultExecutable: string;
  private readonly handles = new Set<ManagedProcess>();

  constructor(options: ProcessManagerOptions = {}) {
    this.platform = options.platform ?? currentPlatform();
    this.logger = options.logger;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.defaultExecutable = options.defaultExecutable ?? DEFAULT_EXECUTABLE;
  }

  /** Number of children this manager still considers live. */
  get liveCount(): number {
    return this.handles.size;
  }

  liveHandles(): readonly ProcessHandle[] {
    return [...this.handles];
  }

  /** Discovery record: config override -> PATH -> known install locations. */
  async discover(override?: { readonly executablePath?: string }): Promise<DiscoveryResult> {
    return discoverExecutable(override?.executablePath ?? this.defaultExecutable, {
      platform: this.platform,
    });
  }

  /** Discovery that fails with NotInstalledError plus install instructions. */
  async resolveExecutablePath(override?: { readonly executablePath?: string }): Promise<string> {
    return resolveExecutable(override?.executablePath ?? this.defaultExecutable, {
      platform: this.platform,
    });
  }

  /** Core contract entry point; delegates to spawnAgent. */
  async spawn(options: SpawnOptions): Promise<ProcessHandle> {
    return this.spawnAgent({
      executable: options.executablePath,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      startupTimeoutMs: options.startupTimeoutMs,
      label: options.label,
    });
  }

  async spawnAgent(options: SpawnAgentOptions): Promise<ManagedProcessHandle> {
    validateSpawnOptions(options);
    const env = buildChildEnv(options.env ?? {}, { platform: this.platform });
    const startupTimeoutMs = options.startupTimeoutMs ?? this.startupTimeoutMs;
    const label = options.label ?? "process";

    const child = spawn(options.executable, [...options.args], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // GUI-subsystem children must not flash a console window on Windows.
      windowsHide: true,
      // No shell, ever: args are passed verbatim to the executable.
      shell: false,
      // posix: own process group, so kill(-pid) reaches every descendant.
      detached: this.platform !== "win32",
    });

    try {
      assertPipedChild(child);
    } catch (error) {
      await killProcessTree(child.pid ?? -1, this.platform, "SIGKILL");
      throw error;
    }

    const handle = new ManagedProcess({
      child,
      label,
      platform: this.platform,
      startupTimeoutMs,
      logger: this.logger,
    });
    this.handles.add(handle);
    const removeFromRegistry = handle.onExit(() => {
      this.handles.delete(handle);
    });

    try {
      await handle.waitForSpawn();
    } catch (error) {
      removeFromRegistry();
      this.handles.delete(handle);
      throw error;
    }

    this.logger?.debug("spawned agent process", {
      pid: handle.pid,
      label,
      executable: options.executable,
      startupTimeoutMs,
    });
    return handle;
  }

  /** Idempotent, memoized teardown of one child. */
  async shutdown(handle: ProcessHandle, options: ShutdownOptions = {}): Promise<ShutdownReport> {
    if (!(handle instanceof ManagedProcess)) {
      throw new ConfigError("shutdown() requires a handle created by this ProcessManager");
    }
    return handle.shutdown("manager.shutdown", options);
  }

  /** Tears down every live child; used by signal handlers and teardown. */
  async shutdownAll(
    reason = "manager.shutdown-all",
    options: ShutdownOptions = {},
  ): Promise<readonly ShutdownReport[]> {
    const handles = [...this.handles];
    if (handles.length === 0) return [];
    const settled = await Promise.allSettled(
      handles.map(async (handle) => handle.shutdown(reason, options)),
    );
    const reports: ShutdownReport[] = [];
    for (const entry of settled) {
      if (entry.status === "fulfilled") reports.push(entry.value);
      else this.logger?.error("agent process shutdown failed", { reason: String(entry.reason) });
    }
    return reports;
  }

  /**
   * Best-effort synchronous SIGKILL of every live tree, for `process.on("exit")`
   * where promises can no longer run.
   */
  killAllSync(): number {
    let killed = 0;
    for (const handle of this.handles) {
      if (!handle.running) continue;
      if (killProcessTreeSync(handle.pid, this.platform, "SIGKILL")) killed += 1;
    }
    return killed;
  }

  installSignalHandlers(onSignal: (signal: NodeJS.Signals) => Promise<void>): Unsubscribe {
    const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
    const registered = signals.map((signal) => {
      const listener = (): void => {
        onSignal(signal).catch((error: unknown) => {
          this.logger?.error("signal shutdown failed", { signal, reason: String(error) });
        });
      };
      process.on(signal, listener);
      return { signal, listener };
    });
    return () => {
      for (const { signal, listener } of registered) process.off(signal, listener);
    };
  }
}

/**
 * Client-crash protection. On SIGINT/SIGTERM/SIGHUP every live child runs the
 * shutdown ladder (fire-and-forget while the child handles keep the loop
 * alive); the exit code is preserved if the app already chose one. On `exit`
 * only synchronous work is possible, so the trees get SIGKILL.
 *
 * The stdin-EOF layer is automatic: our pipe closes when the client dies and
 * vibe-acp exits on disconnect, so a hard client crash still tears the agent
 * down without a watchdog process. Linux PR_SET_PDEATHSIG would need a native
 * prctl call (native addons are out of scope), so the guarantee is layered:
 * stdin EOF + process-group kill + these signal guards.
 */
export function installExitGuards(
  manager: ProcessManager,
  options: ExitGuardOptions = {},
): Unsubscribe {
  const reason = options.reason ?? "client-exit";
  const detachSignals =
    options.reapOnly === true
      ? (): void => undefined
      : manager.installSignalHandlers(async (signal) => {
          options.onSignal?.(signal);
          await manager.shutdownAll(`${reason}:${signal}`);
          if (process.exitCode === undefined) process.exitCode = signalExitCode(signal);
        });
  const onExit = (): void => {
    manager.killAllSync();
  };
  process.on("exit", onExit);
  return () => {
    detachSignals();
    process.off("exit", onExit);
  };
}

/**
 * Reap-only guard for consumers that must not touch host signal handling or the
 * host exit code (the OpenCode plugin). Equivalent to
 * `installExitGuards(manager, { reapOnly: true })`: one `exit` listener that
 * SIGKILLs every live child tree, nothing else.
 */
export function installReapOnlyGuard(manager: ProcessManager): Unsubscribe {
  return installExitGuards(manager, { reapOnly: true });
}

/** Shell convention: 128 + signal number. */
function signalExitCode(signal: NodeJS.Signals): number {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    default:
      return 129;
  }
}

function validateSpawnOptions(options: SpawnAgentOptions): void {
  if (typeof options.executable !== "string" || options.executable.trim().length === 0) {
    throw new ConfigError("executable must be a non-empty path");
  }
  if (!isAbsolute(options.executable)) {
    throw new ConfigError(`executable must be an absolute path (got "${options.executable}")`);
  }
  if (!Array.isArray(options.args)) {
    throw new ConfigError("args must be a literal string array, never a command string");
  }
  for (const arg of options.args) {
    if (typeof arg !== "string") throw new ConfigError("every arg must be a string");
  }
  if (typeof options.cwd !== "string" || !isAbsolute(options.cwd)) {
    throw new ConfigError(`cwd must be an absolute path (got "${String(options.cwd)}")`);
  }
  if (options.env !== undefined) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value !== undefined && typeof value !== "string") {
        throw new ConfigError(`env.${key} must be a string or undefined`);
      }
    }
  }
}

/** Internal helpers re-exported for deterministic unit tests. */
export {
  buildTaskkillArgs as _buildTaskkillArgs,
  isProcessAlive as _isProcessAlive,
  isProcessGroupAlive as _isProcessGroupAlive,
  killProcessTree as _killProcessTree,
} from "./kill.js";
