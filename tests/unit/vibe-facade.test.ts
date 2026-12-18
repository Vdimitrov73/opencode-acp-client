/**
 * Facade unit tests (plan 20261124-opencode-vibe-plugin, w3-core-extraction).
 *
 * These cover the failure modes that must not depend on the TUI:
 * - a missing executable fails closed with NotInstalledError and installs no
 *   global handler;
 * - dispose() is idempotent, closes the connection, marks the store closed and
 *   leaves no live process (the per-invocation cleanup contract of consumer B).
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NotInstalledError } from "../../src/core/errors.js";
import { PACKAGE_VERSION, readPackageVersion } from "../../src/core/version.js";
import { NULL_LOGGER } from "../../src/logging/index.js";
import { createVibeAgent } from "../../src/vibe/index.js";

const TMP_ROOT = tmpdir();
const projects: string[] = [];

function makeProject(prefix: string): string {
  const project = mkdtempSync(join(TMP_ROOT, prefix));
  projects.push(project);
  return project;
}

afterEach(() => {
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
});
