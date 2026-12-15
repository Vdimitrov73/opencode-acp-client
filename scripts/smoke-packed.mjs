#!/usr/bin/env node
/**
 * Packed-artifact smoke test (N11, Linux/CI): pack both npm packages,
 * install the tarballs into clean temporary directories, and prove the
 * installed artifacts actually run - the root CLI `--check` against the
 * fake agent, and the provider entry importing with its runtime
 * dependencies resolved and `dist/bridge.mjs` present.
 *
 * The provider tarball's `opencode-acp-client: file:..` dependency is a
 * workspace-link convenience that cannot resolve outside this repo, so
 * the smoke rewrites it (in the extracted copy only) to the installed
 * root package - the shape a registry-published pair would have.
 * Node builtins only; requires `npm` and `tar` on PATH.
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROVIDER_DIR = join(REPO_ROOT, "opencode-vibe-provider");
const FAKE_AGENT = join(REPO_ROOT, "tests", "fake-agent", "fake-agent.mjs");

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", shell: false, ...options });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`smoke-packed: ${command} ${args.join(" ")} exited ${code}`)),
    );
  });
}

function runCapture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, ...options });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolve(stdout)
        : reject(new Error(`smoke-packed: ${command} ${args.join(" ")} exited ${code}`)),
    );
  });
}

function assertExists(path, label) {
  if (!existsSync(path)) {
    throw new Error(`smoke-packed: missing ${label}: ${path}`);
  }
  console.log(`  ok: ${label}`);
}

async function freshInstallDir(parent, name) {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  await run("npm", ["init", "-y"], { cwd: dir });
  return dir;
}

async function packInto(cwd, destDir) {
  mkdirSync(destDir, { recursive: true });
  await run("npm", ["pack", "--pack-destination", destDir], { cwd });
  const tarball = readdirSync(destDir).find((entry) => entry.endsWith(".tgz"));
  if (tarball === undefined) {
    throw new Error(`smoke-packed: no tarball packed in ${destDir}`);
  }
  return join(destDir, tarball);
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), "vibe-agent-smoke-"));
  console.log(`smoke-packed: workdir ${work}`);
  try {
    const rootTgz = await packInto(REPO_ROOT, join(work, "packs-root"));
    const providerTgz = await packInto(PROVIDER_DIR, join(work, "packs-provider"));
    console.log(`packed: ${rootTgz}\npacked: ${providerTgz}`);

    // --- root package: install and run the installed CLI -------------------
    const rootInstall = await freshInstallDir(work, "root-install");
    await run("npm", ["install", "--prefix", rootInstall, "--omit=dev", rootTgz]);
    const rootPkg = join(rootInstall, "node_modules", "opencode-acp-client");
    assertExists(join(rootPkg, "dist", "cli", "main.js"), "installed CLI entry");
    assertExists(join(rootPkg, "dist", "vibe", "index.js"), "installed facade entry");
    assertExists(join(rootPkg, "bin", "opencode-acp-client.js"), "installed bin launcher");
    for (const dep of ["@agentclientprotocol/sdk", "zod", "diff"]) {
      assertExists(
        join(rootInstall, "node_modules", dep, "package.json"),
        `root runtime dependency ${dep}`,
      );
    }
    const checkOut = await runCapture(
      process.execPath,
      [join(rootPkg, "dist", "cli", "main.js"), "--check", "--vibe-acp", FAKE_AGENT],
      { cwd: rootInstall },
    );
    if (!checkOut.includes("result: ok")) {
      throw new Error(`smoke-packed: installed --check did not report ok:\n${checkOut}`);
    }
    console.log("  ok: installed CLI --check against the fake agent (result: ok)");

    // --- provider package: install beside the root tarball and import ------
    // Stage both tarballs as directories, rewrite the provider's
    // workspace-only `file:..` dep to the staged root package, then let
    // npm install the staged provider with its registry dependencies
    // resolved (the shape a published pair would have).
    const staging = join(work, "staging");
    const stagedRoot = join(staging, "opencode-acp-client");
    const stagedProvider = join(staging, "opencode-vibe-provider");
    mkdirSync(stagedRoot, { recursive: true });
    mkdirSync(stagedProvider, { recursive: true });
    await run("tar", ["-xzf", rootTgz, "--strip-components=1", "-C", stagedRoot]);
    await run("tar", ["-xzf", providerTgz, "--strip-components=1", "-C", stagedProvider]);
    assertExists(join(stagedProvider, "dist", "index.js"), "provider entry");
    assertExists(join(stagedProvider, "dist", "bridge.mjs"), "provider bridge script");
    const stagedPkgPath = join(stagedProvider, "package.json");
    const stagedPkg = JSON.parse(readFileSync(stagedPkgPath, "utf8"));
    stagedPkg.dependencies["opencode-acp-client"] = `file:${stagedRoot}`;
    writeFileSync(stagedPkgPath, `${JSON.stringify(stagedPkg, null, 2)}\n`, "utf8");

    const providerInstall = await freshInstallDir(work, "provider-install");
    await run("npm", ["install", "--prefix", providerInstall, "--omit=dev", "--install-links", stagedProvider]);
    const installedProvider = join(
      providerInstall,
      "node_modules",
      "opencode-vibe-provider",
    );
    assertExists(join(installedProvider, "dist", "bridge.mjs"), "installed bridge script");
    assertExists(
      join(providerInstall, "node_modules", "@opencode", "plugin", "package.json"),
      "provider runtime dependency @opencode/plugin",
    );
    await runCapture(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "const m = await import('opencode-vibe-provider'); " +
          "if (m.default === undefined || m.default === null) throw new Error('provider default export missing'); " +
          "console.log('provider import ok: ' + typeof m.default);",
      ],
      { cwd: providerInstall },
    );
    console.log("  ok: installed provider entry imports");

    console.log("smoke-packed: PASS");
  } finally {
    if (!process.argv.includes("--keep")) {
      rmSync(work, { recursive: true, force: true });
    } else {
      console.log(`smoke-packed: kept workdir ${work}`);
    }
  }
}

await main();
