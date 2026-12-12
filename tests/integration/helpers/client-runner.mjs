#!/usr/bin/env node
// Client-crash harness for the orphan test in tests/integration/e2e.test.ts.
//
// Runs the facade agent in its own OS process, opens a session and starts a
// long streaming turn against the fake agent, then waits forever. The test
// kills THIS process with SIGKILL and asserts the agent child dies from stdin
// EOF, so no agent is orphaned when the client disappears.
//
// argv: <projectDir> <scenario> <pidFile> <fakeAgentPath>
// Run through helpers/ts-loader.mjs so the TypeScript sources can be imported:
//   node --experimental-loader ./ts-loader.mjs ./client-runner.mjs ...
//
// Never writes to stdout (the parent only needs the pid file).

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createVibeAgent } from "../../../src/vibe/index.ts";
import { defaultAppConfig } from "../../../src/core/config.ts";

const [projectDir, scenario, pidFile, fakeAgentPath] = process.argv.slice(2);

if (
  projectDir === undefined ||
  scenario === undefined ||
  pidFile === undefined ||
  fakeAgentPath === undefined
) {
  process.stderr.write(
    "usage: client-runner.mjs <projectDir> <scenario> <pidFile> <fakeAgentPath>\n",
  );
  process.exit(2);
}

let resolveDone = () => undefined;
const done = new Promise((resolve) => {
  resolveDone = resolve;
});

try {
  const agent = await createVibeAgent({
    projectDir,
    executablePath: process.execPath,
    args: [fakeAgentPath, "--scenario", scenario],
    env: {
      FAKE_AGENT_EVENTS: join(projectDir, ".fake-events.jsonl"),
      FAKE_AGENT_LOG: join(projectDir, ".fake-requests.jsonl"),
      FAKE_AGENT_LOG_RESET: "1",
    },
    clientInfo: { name: "opencode-acp-client", version: "0.0.0-client-runner" },
    config: {
      startupTimeoutMs: 10_000,
      requestTimeoutMs: 10_000,
      permissionPolicy: defaultAppConfig().permissionPolicy,
    },
    onDisconnect: () => resolveDone(),
  });
  await agent.createSession();
  writeFileSync(
    pidFile,
    `${JSON.stringify({ clientPid: process.pid, agentPid: agent.pid })}\n`,
  );
  // Deliberately unawaited: the process must stay alive mid-turn until killed.
  agent.runTask("client crash turn").catch(() => undefined);
  await done;
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  try {
    writeFileSync(pidFile, `${JSON.stringify({ error: reason })}\n`);
  } catch {
    // The parent will time out waiting and report its own diagnostics.
  }
  process.stderr.write(`client-runner: ${reason}\n`);
  process.exit(1);
}
