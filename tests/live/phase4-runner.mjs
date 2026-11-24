#!/usr/bin/env node
// Phase 4 child process (Windows only), launched by tests/live/live-verify.mjs.
//
// Starts a real vibe-acp session, sends exactly one billable prompt that asks
// for a long-running terminal command, waits until the terminal exists, then
// writes {clientPid, vibePid, terminalPid} to the pid file and parks so the
// parent can kill THIS process abruptly (taskkill /F, no /T).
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
  waitFor,
} = await import("./lib/harness.mjs");

const [projectDir, pidFile, executablePath] = process.argv.slice(2);

if (typeof projectDir !== "string" || typeof pidFile !== "string") {
  process.stderr.write("usage: phase4-runner.mjs <projectDir> <pidFile> [vibe-acp path]\n");
  process.exit(2);
}

const TERMINAL_WAIT_MS = 180_000;

function writePids(payload) {
  try {
    writeFileSync(pidFile, `${JSON.stringify(payload)}\n`, "utf8");
  } catch (error) {
    process.stderr.write(`phase4-runner: cannot write pid file: ${describeError(error).message}\n`);
  }
}

let ctx = null;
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

  // Deliberately unawaited: the parent kills this process mid-turn.
  ctx.session.prompt(PROMPTS.phase3).catch(() => undefined);

  const started = await waitFor(
    () => ctx.terminalTap.records.some((record) => record.op === "create"),
    TERMINAL_WAIT_MS,
    250,
  );
  const terminalPid = ctx.terminalTap.terminalPids[0]?.pid ?? null;

  writePids({
    clientPid: process.pid,
    vibePid: ctx.pid,
    terminalPid,
    terminalObserved: started,
    at: new Date().toISOString(),
  });
  process.stderr.write(
    `phase4-runner: parked client=${process.pid} vibe=${ctx.pid} terminal=${String(terminalPid)} ` +
      `observed=${started}\n`,
  );

  // Keep the event loop alive without holding any shutdown path open; the
  // parent is expected to terminate this process.
  setInterval(() => undefined, 60_000);
} catch (error) {
  const detail = describeError(error);
  writePids({ clientPid: process.pid, error: detail.message, at: new Date().toISOString() });
  process.stderr.write(`phase4-runner: ${detail.message}\n`);
  process.exit(1);
}
