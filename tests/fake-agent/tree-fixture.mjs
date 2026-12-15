// Process-tree fixture for the N11 containment tests (src/process):
// spawns a real child -> grandchild chain and hangs, recording every pid
// in <dir>. Modes:
//   tree   root -> child -> grandchild, all hang (intact parent chain)
//   orphan root -> child, which spawns the grandchild and then EXITS,
//          leaving the grandchild reparented outside the chain
// The grandchild always hangs ignoring stdin, so only a tree kill ends it.
//
// Parents await the child's `spawn` event before recording their pid or
// (orphan-child) exiting, so a pid file is only ever written for a child
// that is confirmed running. Spawn failures write <role>-spawn-error.txt
// and exit nonzero instead of leaving the test to guess.

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const [mode, dir] = process.argv.slice(2);

function writePid(name) {
  writeFileSync(join(dir, name), String(process.pid));
}

function hang() {
  setInterval(() => {}, 1000);
}

function spawnRole(role) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [self, role, dir], { stdio: "ignore" });
    child.once("spawn", () => resolve(child.pid));
    child.once("error", (error) => {
      try {
        writeFileSync(join(dir, `${role}-spawn-error.txt`), String(error?.message ?? error));
      } catch {
        // Best effort: the nonzero exit below is the diagnostic signal.
      }
      reject(error);
    });
  });
}

if (mode === "grandchild") {
  writePid("grandchild.pid");
  hang();
} else if (mode === "child" || mode === "orphan-child") {
  try {
    await spawnRole("grandchild");
  } catch {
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
