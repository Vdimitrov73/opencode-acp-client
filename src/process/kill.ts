/**
 * Process-tree kill helpers (docs/architecture.md 9.2).
 *
 * The agent may spawn its own children (shells, language servers). Killing
 * only the direct child leaves orphans, so:
 * - posix: the child is spawned `detached: true`, i.e. it leads its own process
 *   group, and we signal the group (`kill(-pid)`), falling back to the pid when
 *   the group is already gone;
 * - win32: `TerminateProcess` only reaches the direct child, so we run
 *   `taskkill /pid <pid> /T /F` with an argument array.
 */

import { spawn } from "node:child_process";
import type { Platform } from "../core/process.js";

/** taskkill arguments that kill a whole tree; `/T` is the orphan guard. */
export function buildTaskkillArgs(pid: number): readonly string[] {
  return ["/pid", String(pid), "/T", "/F"];
}

/** Sends `signal` to the process group (posix) or tree (Windows). */
export async function killProcessTree(
  pid: number,
  platform: Platform,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<boolean> {
  if (!isSignalablePid(pid)) return false;
  if (platform === "win32") return runTaskkill(pid);
  return signalGroupOrProcess(pid, signal);
}

/** Synchronous best effort, for the `process.on("exit")` guard. */
export function killProcessTreeSync(
  pid: number,
  platform: Platform,
  signal: NodeJS.Signals = "SIGKILL",
): boolean {
  if (!isSignalablePid(pid)) return false;
  if (platform === "win32") {
    try {
      const child = spawn("taskkill", buildTaskkillArgs(pid), {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
        detached: true,
      });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }
  return signalGroupOrProcess(pid, signal);
}

/** True while the direct child exists (EPERM still means "exists"). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True while any member of the child's process group exists. */
export function isProcessGroupAlive(pid: number, platform: Platform): boolean {
  if (platform === "win32") return isProcessAlive(pid);
  if (!isSignalablePid(pid)) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isSignalablePid(pid: number): boolean {
  // pid 0 signals the caller's group and pid 1 is init; never target either.
  return Number.isInteger(pid) && pid > 1;
}

function signalGroupOrProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH") return false;
    // The group leader may already be reaped while the child still runs.
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

function runTaskkill(pid: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (killed: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(killed);
    };
    try {
      const child = spawn("taskkill", buildTaskkillArgs(pid), {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
      child.once("error", () => {
        // taskkill missing or blocked: fall back to TerminateProcess.
        try {
          process.kill(pid, "SIGKILL");
          finish(true);
        } catch {
          finish(false);
        }
      });
      // 0 = killed, 128 = process not found (already gone): both are success.
      child.once("exit", (code) => finish(code === 0 || code === 128));
    } catch {
      finish(false);
    }
  });
}
