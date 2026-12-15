/**
 * Integration tests for the CLI diagnostic and headless facade (task T16).
 *
 * All scenarios use the real ProcessManager and the fake ACP agent, so process
 * spawning, the NDJSON transport and the shutdown ladder are exercised end to
 * end. The fake agent's request log is the source of truth for the "no prompt"
 * guarantee.
 *
 * Manual invocations:
 *   node bin/opencode-acp-client.js --check
 *   node bin/opencode-acp-client.js --check --vibe-acp node -- \
 *     "$PWD/tests/fake-agent/fake-agent.mjs" --scenario log-requests
 * The CLI invocation prints the handshake report. The zero-prompt assertion
 * needs FAKE_AGENT_LOG, which is injected through spawnEnv here: the agent
 * child env is allowlisted (src/process/env.ts), so arbitrary shell variables
 * are intentionally not inherited.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createVibeAgent } from "../../src/vibe/index.js";
import { defaultAppConfig } from "../../src/core/config.js";
import { NULL_LOGGER } from "../../src/logging/index.js";
import { runCheck } from "../../src/cli/check.js";

const TMP_ROOT = tmpdir();
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");
const STABLE_TIMEOUT_MS = 10_000;

function createProject(): string {
  return mkdtempSync(join(TMP_ROOT, "cli-int-"));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJsonl<T>(path: string): T[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

function requestMethods(path: string): string[] {
  return readJsonl<{ method: string }>(path).map((entry) => entry.method);
}

describe("--check diagnostic", () => {
  it("completes initialize only, prints capabilities and leaves no orphan", async () => {
    const project = createProject();
    const logPath = join(project, ".requests.jsonl");
    const lines: string[] = [];

    try {
      const result = await runCheck({
        projectDir: project,
        executablePath: process.execPath,
        args: [FAKE_AGENT, "--scenario", "log-requests"],
        spawnEnv: { FAKE_AGENT_LOG: logPath, FAKE_AGENT_LOG_RESET: "1" },
        stdout: (line) => lines.push(line),
        logger: NULL_LOGGER,
        version: "0.0.0-test",
        timeoutMs: STABLE_TIMEOUT_MS,
      });

      const output = lines.join("\n");
      expect(result.exitCode).toBe(0);
      expect(result.summary).toBe("ok");
      expect(output).toContain("protocolVersion: 1");
      expect(output).toContain("agentInfo.name: fake-vibe");
      expect(output).toContain("agentInfo.version: 0.0.0-test");
      expect(output).toContain("clientCapabilities:");
      expect(output).toContain('"terminal":true');
      expect(output).toContain("supportedFeatures: ");
      expect(output).toMatch(/supportedFeatures: .*session\.load/);
      expect(output).toContain("authMethods: browser-auth");
      expect(output).toContain("does not authenticate");
      expect(output).toContain("result: ok");

      const methods = requestMethods(logPath);
      expect(methods).toContain("initialize");
      expect(methods).not.toContain("session/new");
      expect(methods).not.toContain("session/prompt");
      expect(methods).not.toContain("authenticate");

      expect(result.processExited).toBe(true);
      expect(result.pid).not.toBeNull();
      expect(isAlive(result.pid ?? -1)).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("exits 1 with install instructions when vibe-acp is absent", async () => {
    const project = createProject();
    const emptyPath = createProject();
    const lines: string[] = [];

    try {
      const result = await runCheck({
        projectDir: project,
        executablePath: "vibe-acp",
        discovery: {
          platform: "linux",
          env: { PATH: emptyPath, HOME: emptyPath },
          knownLocations: [],
        },
        stdout: (line) => lines.push(line),
        logger: NULL_LOGGER,
        version: "0.0.0-test",
        timeoutMs: STABLE_TIMEOUT_MS,
      });

      const output = lines.join("\n");
      expect(result.exitCode).toBe(1);
      expect(result.pid).toBeNull();
      expect(output).toContain("vibe-acp not found");
      expect(output).toContain("uv tool install mistral-vibe");
      expect(output).toContain("https://docs.mistral.ai/vibe/code/cli/install-setup");
      expect(output).toContain("--vibe-acp <path>");
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(emptyPath, { recursive: true, force: true });
    }
  });
});

describe("CLI entry point", () => {
  // Failure guarded: a missing or stripped shebang makes dist/cli/main.js
  // non-executable, breaking `npm link` and npm-installed bin shims.
  it("keeps the node shebang in source and in the built entry point", () => {
    const source = readFileSync(join(process.cwd(), "src", "cli", "main.ts"), "utf8");
    expect(source.split("\n", 1)[0]).toBe("#!/usr/bin/env node");

    const built = join(process.cwd(), "dist", "cli", "main.js");
    if (existsSync(built)) {
      expect(readFileSync(built, "utf8").split("\n", 1)[0]).toBe("#!/usr/bin/env node");
    }
  });
});

describe("facade composition (headless)", () => {
  it("opens a session, streams a turn into the store and shuts down cleanly", async () => {
    const project = createProject();
    const logPath = join(project, ".requests.jsonl");
    const eventsPath = join(project, ".events.jsonl");
    const agent = await createVibeAgent({
      projectDir: project,
      executablePath: process.execPath,
      args: [FAKE_AGENT, "--scenario", "stream"],
      env: {
        FAKE_AGENT_LOG: logPath,
        FAKE_AGENT_LOG_RESET: "1",
        FAKE_AGENT_EVENTS: eventsPath,
      },
      logger: NULL_LOGGER,
      clientInfo: { name: "opencode-acp-client", version: "0.0.0-test" },
      config: {
        startupTimeoutMs: STABLE_TIMEOUT_MS,
        requestTimeoutMs: STABLE_TIMEOUT_MS,
        promptIdleTimeoutMs: STABLE_TIMEOUT_MS,
        permissionPolicy: defaultAppConfig().permissionPolicy,
      },
    });

    try {
      await agent.createSession();
      expect(agent.client.protocolVersion).toBe(1);
      expect(agent.session.active?.cwd).toBe(realpathSync(project));

      const result = await agent.runTask("hello");
      expect(result.stopReason).toBe("end_turn");

      const state = agent.store.getState();
      const segments = state.conversation.finalized.flatMap((entry) => entry.segments);
      const text = segments
        .filter((segment) => segment.kind === "text")
        .map((segment) => (segment.kind === "text" ? segment.text : ""))
        .join("");
      expect(text).toContain("Hello from the fake agent.");
      expect(segments.some((segment) => segment.kind === "toolcall")).toBe(true);
      expect(segments.some((segment) => segment.kind === "diff")).toBe(true);
      expect(state.plan).toHaveLength(3);

      expect(requestMethods(logPath)).toContain("session/new");
      expect(requestMethods(logPath)).toContain("session/prompt");
    } finally {
      await agent.dispose();
    }

    expect(agent.client.status).toBe("closed");
    expect(agent.pid).toBeGreaterThan(0);
    expect(isAlive(agent.pid)).toBe(false);
    rmSync(project, { recursive: true, force: true });
  });
});
