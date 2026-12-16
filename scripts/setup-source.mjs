#!/usr/bin/env node
/**
 * Cross-platform developer setup (`npm run setup`): install and build the
 * root facade/CLI, then install and build the OpenCode provider plugin.
 *
 * Node builtins only, with spawn() argument arrays and shell:false. No shell
 * strings and no lifecycle-script dependency. The provider depends on the
 * published "vibe-acp-client" caret semver range; after building the root, the
 * script packs the local root package to a temporary directory and installs it
 * over the provider's node_modules copy with --no-save --no-package-lock
 * --ignore-scripts, so a source checkout always runs its own root code without
 * touching either committed manifest or lockfile.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER_DIR = join(REPO_ROOT, "opencode-vibe-provider");
const PROVIDER_MANIFEST = join(PROVIDER_DIR, "package.json");
const CARET_RANGE_RE = /^\^\d+\.\d+\.\d+$/;

function npmInvocation(args) {
  const npmExecPath = process.env.npm_execpath;
  if (
    typeof npmExecPath === "string" &&
    npmExecPath.endsWith(".js") &&
    existsSync(npmExecPath)
  ) {
    return [process.execPath, [npmExecPath, ...args]];
  }
  return [process.platform === "win32" ? "npm.cmd" : "npm", args];
}

function runNpm(args, cwd) {
  const [command, commandArgs] = npmInvocation(args);
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd,
      stdio: "inherit",
      shell: false,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const reason = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
      reject(new Error(`setup-source: npm ${args.join(" ")} in ${cwd} failed (${reason})`));
    });
  });
}

function readProviderManifest() {
  return JSON.parse(readFileSync(PROVIDER_MANIFEST, "utf8"));
}

async function packRoot(destination) {
  await runNpm(["pack", "--pack-destination", destination], REPO_ROOT);
  const tarball = readdirSync(destination).find((entry) => entry.endsWith(".tgz"));
  if (tarball === undefined) {
    throw new Error(`setup-source: no root tarball packed in ${destination}`);
  }
  return join(destination, tarball);
}

async function main() {
  const providerManifest = readProviderManifest();
  const facadeSpec = providerManifest?.dependencies?.["vibe-acp-client"];
  if (typeof facadeSpec !== "string" || !CARET_RANGE_RE.test(facadeSpec)) {
    throw new Error(
      `setup-source: unsupported dependencies.vibe-acp-client value ${JSON.stringify(facadeSpec)}; expected a caret semver range`,
    );
  }

  const workDir = mkdtempSync(join(tmpdir(), "vibe-acp-client-setup-"));
  try {
    await runNpm(["ci"], REPO_ROOT);
    await runNpm(["run", "build"], REPO_ROOT);

    const rootTgz = await packRoot(workDir);

    await runNpm(["ci"], PROVIDER_DIR);
    await runNpm(
      [
        "install",
        "--no-save",
        "--no-package-lock",
        "--ignore-scripts",
        rootTgz,
      ],
      PROVIDER_DIR,
    );
    await runNpm(["run", "build"], PROVIDER_DIR);

    console.log(
      "setup-source: root and provider built with the freshly packed local facade overlay",
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
