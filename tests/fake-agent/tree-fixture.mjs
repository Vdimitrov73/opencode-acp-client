// Process-tree fixture for the N11 containment tests (src/process):
// spawns a real child -> grandchild chain and hangs, recording every pid
// in <dir>. Modes:
//   tree   root -> child -> grandchild, all hang (intact parent chain)
//   orphan root -> child, which spawns the grandchild and then EXITS,
//          leaving the grandchild reparented outside the chain
// The grandchild always hangs ignoring stdin, so only a tree kill ends it.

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
  spawn(process.execPath, [self, role, dir], { stdio: "ignore" });
}

if (mode === "grandchild") {
  writePid("grandchild.pid");
  hang();
} else if (mode === "child" || mode === "orphan-child") {
  spawnRole("grandchild");
  writePid("child.pid");
  if (mode === "orphan-child") process.exit(0);
  hang();
} else {
  spawnRole(mode === "orphan" ? "orphan-child" : "child");
  writePid("root.pid");
  hang();
}
