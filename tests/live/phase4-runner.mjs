#!/usr/bin/env node
// Phase 4 child process (Windows only), launched by tests/live/live-verify.mjs.
//
// Starts a real vibe-acp session, sends exactly one billable prompt that asks
// for a long-running command, then parks so the parent can kill THIS process
// abruptly (taskkill /F, no /T).
//
// The pid file is written twice:
//   1. right after session/new: {clientPid, vibePid, stage:"session"}, so the
//      parent never races a null/absent pid file;
//   2. once the long-running command is observed: {clientPid, vibePid,
//      stage:"parked", terminalObserved, terminalPid, children}.
//
// Live finding F2: vibe 3.1.2 in local mode runs the command through its own
// builtin bash tool and never sends ACP terminal/create, so "the terminal" is a
// child of vibe-acp, not of this client. Detection therefore mirrors phase 3
// (a store tool call with toolKind "execute" OR a terminal/create record), and
// terminalPid is informational, read from vibe's child list via CIM.
//
// Nothing is written to stdout: the parent only needs the pid file. No
// credential, config or dotenv file is read here either.
//
// argv: <projectDir> <pidFile> [vibe-acp path]

import { writeFileSync } from "node:fs";
import { registerTsLoader } from "./lib/loader.mjs";

registerTsLoader();

const {
  PROMPTS,
  connectLive,
  describeError,
  listChildProcessesWin32,
  sleep,
  storeSnapshot,
  waitFor,
} = await import("./lib/harness.mjs");

const [projectDir, pidFile, executablePath] = process.argv.slice(2);

if (typeof projectDir !== "string" || typeof pidFile !== "string") {
  process.stderr.write("usage: phase4-runner.mjs <projectDir> <pidFile> [vibe-acp path]\n");
  process.exit(2);
}

// Shorter than the parent's 180s wait: the parent must always get a usable pid
// file to act on, even when the model never reaches an execute tool call.
const DETECT_WAIT_MS = 90_000;
// The builtin bash child can appear a moment after the tool call update.
const CHILD_SCAN_ATTEMPTS = 10;
const CHILD_SCAN_INTERVAL_MS = 1_000;

let ctx = null;

function writePids(payload) {
  try {
    writeFileSync(pidFile, `${JSON.stringify(payload)}\n`, "utf8");
  } catch (error) {
    process.stderr.write(`phase4-runner: cannot write pid file: ${describeError(error).message}\n`);
  }
}

/** Same signal phase 3 uses: an execute tool call, or an ACP terminal create. */
function longRunningObserved() {
  if (ctx.terminalTap.records.some((record) => record.op === "create")) return true;
  return storeSnapshot(ctx.store).toolCalls.some((toolCall) => toolCall.toolKind === "execute");
}

try {
  ctx = await connectLive({
    projectDir,
    executablePath: typeof executablePath === "string" && executablePath.length > 0
      ? executablePath
      : null,
    requestTimeoutMs: 180_000,
  });
  ctx.rootSetCaseSensitive = ctx.client.rootSet?.caseSensitive ?? process.platform !== "win32";

  await ctx.session.newSession(projectDir);

  // Stage 1: pids on disk before the prompt, so a later timeout is never
  // reported to the parent as "no pids".
  writePids({
    clientPid: process.pid,
    vibePid: ctx.pid,
    stage: "session",
    at: new Date().toISOString(),
  });

  // Deliberately unawaited: the parent kills this process mid-turn.
  ctx.session.prompt(PROMPTS.phase3).catch(() => undefined);

  const observed = await waitFor(longRunningObserved, DETECT_WAIT_MS, 250);
  const creates = ctx.terminalTap.records.filter((record) => record.op === "create");

  let scan = await listChildProcessesWin32(ctx.pid);
  for (
    let attempt = 0;
    attempt < CHILD_SCAN_ATTEMPTS && observed && scan.children.length === 0;
    attempt += 1
  ) {
    await sleep(CHILD_SCAN_INTERVAL_MS);
    scan = await listChildProcessesWin32(ctx.pid);
  }

  const acpTerminalPid = ctx.terminalTap.terminalPids[0]?.pid ?? null;
  const terminalPid = acpTerminalPid ?? scan.children[0]?.pid ?? null;

  writePids({
    clientPid: process.pid,
    vibePid: ctx.pid,
    stage: "parked",
    terminalObserved: observed,
    acpTerminalObserved: creates.length > 0,
    terminalPid,
    children: scan.children,
    childScan: { ok: scan.ok, reason: scan.reason ?? null },
    at: new Date().toISOString(),
  });
  process.stderr.write(
    `phase4-runner: parked client=${process.pid} vibe=${ctx.pid} observed=${observed} ` +
      `terminal=${String(terminalPid)} children=[${scan.children
        .map((child) => `${child.pid}:${String(child.name)}`)
        .join(" ")}]\n`,
  );

  // Keep the event loop alive without holding any shutdown path open; the
  // parent is expected to terminate this process.
  setInterval(() => undefined, 60_000);
} catch (error) {
  const detail = describeError(error);
  writePids({
    clientPid: process.pid,
    vibePid: ctx === null ? null : ctx.pid,
    stage: "error",
    error: detail.message,
    at: new Date().toISOString(),
  });
  process.stderr.write(`phase4-runner: ${detail.message}\n`);
  // The parent reaps this pid, but a vibe-acp spawned after connectLive's own
  // cleanup must not outlive us either; killAllSync is synchronous.
  if (ctx !== null) {
    try {
      ctx.manager.killAllSync();
    } catch {
      // Best effort.
    }
  }
  process.exit(1);
}
