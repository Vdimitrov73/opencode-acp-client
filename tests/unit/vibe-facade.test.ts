/**
 * Facade unit tests (plan 20261124-opencode-vibe-plugin, w3-core-extraction).
 *
 * These cover the failure modes that must not depend on the TUI:
 * - a missing executable fails closed with NotInstalledError and installs no
 *   global handler;
 * - dispose() is idempotent, closes the connection, marks the store closed and
 *   leaves no live process (the per-invocation cleanup contract of consumer B).
 */

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NotInstalledError } from "../../src/core/errors.js";
import { PACKAGE_VERSION, readPackageVersion } from "../../src/core/version.js";
import { NULL_LOGGER } from "../../src/logging/index.js";
import { _isProcessAlive } from "../../src/process/index.js";
import { createVibeAgent, type VibeAgent } from "../../src/vibe/index.js";

const TMP_ROOT = tmpdir();
const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");

const projects: string[] = [];
const agents: VibeAgent[] = [];

function makeProject(prefix: string): string {
  const project = mkdtempSync(join(TMP_ROOT, prefix));
  projects.push(project);
  writeFileSync(join(project, "hello.txt"), "hello from the facade project\n");
  return project;
}

afterEach(async () => {
  for (const agent of agents.splice(0)) {
    try {
      await agent.dispose();
    } catch {
      // Each test asserts its own teardown; cleanup continues regardless.
    }
  }
  for (const project of projects.splice(0)) {
    rmSync(project, { recursive: true, force: true });
  }
});

describe("package version", () => {
  it("reads the real package version from package.json", () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    ) as { readonly version: string };
    expect(readPackageVersion()).toBe(manifest.version);
    expect(PACKAGE_VERSION).toBe(manifest.version);
    expect(PACKAGE_VERSION).not.toBe("0.0.0");
  });
});

describe("createVibeAgent", () => {
  it("fails closed on a missing executable without installing a global handler", async () => {
    const project = makeProject("vibe-unit-missing-");
    const exitListenersBefore = process.listenerCount("exit");

    const error: unknown = await createVibeAgent({
      projectDir: project,
      executablePath: join(project, "missing-vibe-acp"),
      logger: NULL_LOGGER,
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(NotInstalledError);
    expect(process.listenerCount("exit")).toBe(exitListenersBefore);
  });

  it("exposes the handles, creates a session and disposes idempotently", async () => {
    const project = makeProject("vibe-unit-dispose-");
    const eventsPath = join(project, ".fake-events.jsonl");
    const agent = await createVibeAgent({
      projectDir: project,
      executablePath: process.execPath,
      args: [FAKE_AGENT, "--scenario", "default"],
      env: { FAKE_AGENT_EVENTS: eventsPath, FAKE_AGENT_LOG_RESET: "1" },
      logger: NULL_LOGGER,
    });
    agents.push(agent);

    expect(agent.pid).toBeGreaterThan(1);
    expect(agent.ledger.protocolVersion).toBe(1);
    expect(agent.executablePath).toBe(process.execPath);
    expect(agent.projectDir).toBe(project);
    expect(agent.processManager.liveCount).toBe(1);

    const handle = await agent.createSession();
    expect(handle.cwd).toBe(realpathSync(project));
    expect(agent.store.getState().activeSessionId).toBe(handle.sessionId);

    await agent.dispose();
    await agent.dispose();

    expect(agent.client.status).toBe("closed");
    expect(agent.store.getState().connection.status).toBe("closed");
    expect(agent.processManager.liveCount).toBe(0);
    expect(_isProcessAlive(agent.pid)).toBe(false);
  });
});
