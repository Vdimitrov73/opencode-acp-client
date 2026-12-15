// Process-tree fixture for the N11 containment tests (src/process):
// spawns a real child -> grandchild chain and hangs, recording every pid
// in <dir>. Modes:
//   tree   root -> child -> grandchild, all hang (intact parent chain)
//   orphan root -> child, which spawns the grandchild and then EXITS,
//          leaving the grandchild reparented outside the chain
// The grandchild always hangs ignoring stdin, so only a tree kill ends it.
//
// Readiness handshake: a parent awaits its child's `spawn` event, and the
// intermediate parent additionally waits until the grandchild has booted,
// recorded grandchild.pid, and is therefore confirmed running before it
// writes its own pid or (orphan-child) exits. A bare `spawn` event only
// proves process creation, not that the grandchild executed its first
// instruction - on a slow Windows runner the intermediate parent could
// exit before the grandchild ever wrote its pid, and the test would time
// out waiting for a pid file that was never going to appear. Spawn and
// startup failures write a <role>-spawn-error.txt with the actual error
// and exit nonzero, so the test failure names the cause.

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const [mode, dir] = process.argv.slice(2);
const GRANDCHILD_READY_TIMEOUT_MS = 8_000;

function writePid(name) {
  writeFileSync(join(dir, name), String(process.pid));
}

function writeError(name, error) {
  try {
    writeFileSync(join(dir, name), String(error?.message ?? error));
  } catch {
    // Best effort: the nonzero exit below is the diagnostic signal.
  }
}

function hang() {
  setInterval(() => {}, 1000);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnRole(role) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [self, role, dir], {
      stdio: "ignore",
      // win32: libuv kills non-detached children when their Node parent
      // exits, so the orphan case must detach the grandchild to outlive it.
      // POSIX stays attached to keep the root's process group.
      detached: process.platform === "win32" && mode === "orphan-child",
      // win32 locks a process's cwd, briefly even after its pid reads as
      // dead: keep the orphan-case grandchild out of the temp dir.
      cwd: mode === "orphan-child" ? dirname(self) : undefined,
    });
    child.once("spawn", () => resolve(child.pid));
    child.once("error", (error) => {
      writeError(`${role}-spawn-error.txt`, error);
      reject(error);
    });
  });
}

/** Polls until the grandchild has recorded a valid pid, or fails diagnosably. */
async function waitForGrandchildPid() {
  const deadline = Date.now() + GRANDCHILD_READY_TIMEOUT_MS;
  for (;;) {
    try {
      const pid = Number.parseInt(readFileSync(join(dir, "grandchild.pid"), "utf8"), 10);
      if (Number.isInteger(pid) && pid > 1) return pid;
    } catch {
      // Not written yet: the grandchild is still booting.
    }
    if (Date.now() > deadline) {
      throw new Error(
        `grandchild did not record its pid within ${GRANDCHILD_READY_TIMEOUT_MS}ms`,
      );
    }
    await delay(25);
  }
}

if (mode === "grandchild") {
  writePid("grandchild.pid");
  hang();
} else if (mode === "child" || mode === "orphan-child") {
  try {
    await spawnRole("grandchild");
    await waitForGrandchildPid();
  } catch (error) {
    writeError("grandchild-spawn-error.txt", error);
    process.exit(1);
  }
  writePid("child.pid");
  if (mode === "orphan-child") process.exit(0);
  hang();
} else {
  try {
    await spawnRole(mode === "orphan" ? "orphan-child" : "child");
  } catch {
    process.exit(1);
  }
  writePid("root.pid");
  hang();
}
