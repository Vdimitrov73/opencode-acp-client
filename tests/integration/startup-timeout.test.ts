import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StartupTimeoutError } from "../../src/core/errors.js";
import { NULL_LOGGER } from "../../src/logging/index.js";
import { _isProcessAlive } from "../../src/process/index.js";
import { createVibeAgent } from "../../src/vibe/index.js";

const FAKE_AGENT = join(process.cwd(), "tests", "fake-agent", "fake-agent.mjs");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readEvents(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe("startupTimeoutMs bounds spawn + initialize", () => {
  it("fails within the startup budget, kills the hung child tree, and reports a timeout", async () => {
    const project = mkdtempSync(join(tmpdir(), "vibe-startup-timeout-"));
    dirs.push(project);
    const eventsPath = join(project, ".fake-events.jsonl");
    const timeoutMs = 500;
    const startedAt = Date.now();
    const error: unknown = await createVibeAgent({
      projectDir: project,
      executablePath: process.execPath,
      args: [FAKE_AGENT, "--scenario", "init-hang"],
      env: { FAKE_AGENT_EVENTS: eventsPath },
      logger: NULL_LOGGER,
      config: {
        startupTimeoutMs: timeoutMs,
        requestTimeoutMs: 10_000,
      },
    }).then(
      () => null,
      (reason: unknown) => reason,
    );
    const elapsed = Date.now() - startedAt;

    expect(error).toBeInstanceOf(StartupTimeoutError);
    expect((error as StartupTimeoutError).code).toBe("startup-timeout");
    expect((error as StartupTimeoutError).message).toContain(`startup timed out after ${timeoutMs}ms`);
    expect(elapsed).toBeGreaterThanOrEqual(timeoutMs - 100);
    expect(elapsed).toBeLessThan(timeoutMs + 2_000);

    const hung = readEvents(eventsPath).find((event) => event["event"] === "init_hang");
    const pid = hung?.["pid"];
    expect(typeof pid).toBe("number");
    if (typeof pid === "number") {
      expect(_isProcessAlive(pid)).toBe(false);
    }
  }, 10_000);
});
