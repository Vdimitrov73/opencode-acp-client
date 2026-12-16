#!/usr/bin/env node
/**
 * Internal packed-package smoke test (N11, Linux/CI).
 *
 * This is NOT a test of independent npm registry installation. The supported
 * distribution is a Git checkout with two private packages: the root facade/CLI
 * and opencode-vibe-provider, which depends on the root through file:.. .
 *
 * The script packs both packages and verifies:
 *   1. both tarballs carry the required LICENSE and NOTICE files;
 *   2. the packed root tarball installs and its CLI runs --check against the
 *      fake agent;
 *   3. the packed provider tarball installs with its original file:.. dependency
 *      inside the paired root layout (provider beside the unpacked root
 *      package) using the checkout lockfile and a plain npm ci,
 *      resolves the built facade as a package copy, and imports.
 *
 * An earlier version rewrote the provider's file:.. dependency to a staged
 * root directory to approximate a published pair. That rewrite tested an
 * unsupported publication shape rather than the supported paired checkout, so
 * it was removed. The raw provider tarball is not independently installable
 * and is never claimed to be. See docs/distribution.md.
 *
 * Node builtins only; requires `npm` and `tar` on PATH.
 */

import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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

async function listTarball(tarball) {
  const listing = await runCapture("tar", ["-tzf", tarball]);
  return new Set(
    listing
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

function assertTarEntries(entries, required, label) {
  for (const entry of required) {
    if (!entries.has(entry)) {
      throw new Error(`smoke-packed: ${label} is missing required entry ${entry}`);
    }
    console.log(`  ok: ${label} contains ${entry}`);
  }
}

async function main() {
  console.log(
    "smoke-packed: internal packed-package smoke (not an independent npm registry install test)",
  );
  const work = mkdtempSync(join(tmpdir(), "vibe-agent-smoke-"));
  console.log(`smoke-packed: workdir ${work}`);
  try {
    const rootTgz = await packInto(REPO_ROOT, join(work, "packs-root"));
    const providerTgz = await packInto(PROVIDER_DIR, join(work, "packs-provider"));
    console.log(`packed: ${rootTgz}\npacked: ${providerTgz}`);

    const rootEntries = await listTarball(rootTgz);
    assertTarEntries(
      rootEntries,
      [
        "package/LICENSE",
        "package/NOTICE",
        "package/README.md",
        "package/dist/cli/main.js",
        "package/dist/vibe/index.js",
        "package/bin/opencode-acp-client.js",
      ],
      "root tarball",
    );
    const providerEntries = await listTarball(providerTgz);
    assertTarEntries(
      providerEntries,
      [
        "package/LICENSE",
        "package/NOTICE",
        "package/README.md",
        "package/dist/index.js",
        "package/dist/bridge.mjs",
      ],
      "provider tarball",
    );

    // --- root package: install the tarball and run the installed CLI ------
    const rootInstall = await freshInstallDir(work, "root-install");
    await run("npm", ["install", "--prefix", rootInstall, "--omit=dev", rootTgz]);
    const rootPkg = join(rootInstall, "node_modules", "opencode-acp-client");
    assertExists(join(rootPkg, "dist", "cli", "main.js"), "installed CLI entry");
    assertExists(join(rootPkg, "dist", "vibe", "index.js"), "installed facade entry");
    assertExists(join(rootPkg, "bin", "opencode-acp-client.js"), "installed bin launcher");
    assertExists(join(rootPkg, "LICENSE"), "installed root LICENSE");
    assertExists(join(rootPkg, "NOTICE"), "installed root NOTICE");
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

    // --- paired checkout layout (source-only distribution model) -----------
    // Unpack the provider inside the unpacked root package so its original
    // file:.. dependency resolves to the root beside it, exactly as in the
    // supported Git checkout layout. Do not rewrite the dependency or remove
    // private: true.
    const pairedRoot = join(work, "paired-checkout");
    const pairedProvider = join(pairedRoot, "opencode-vibe-provider");
    mkdirSync(pairedProvider, { recursive: true });
    await run("tar", ["-xzf", rootTgz, "--strip-components=1", "-C", pairedRoot]);
    await run("tar", ["-xzf", providerTgz, "--strip-components=1", "-C", pairedProvider]);
    assertExists(join(pairedRoot, "LICENSE"), "paired root LICENSE");
    assertExists(join(pairedRoot, "NOTICE"), "paired root NOTICE");
    assertExists(join(pairedProvider, "LICENSE"), "paired provider LICENSE");
    assertExists(join(pairedProvider, "NOTICE"), "paired provider NOTICE");

    const providerManifest = JSON.parse(
      readFileSync(join(pairedProvider, "package.json"), "utf8"),
    );
    if (providerManifest.private !== true) {
      throw new Error("smoke-packed: paired provider must remain private");
    }
    if (providerManifest.dependencies?.["opencode-acp-client"] !== "file:..") {
      throw new Error(
        'smoke-packed: paired provider must keep "opencode-acp-client": "file:.."',
      );
    }
    console.log("  ok: paired provider manifest stays private with file:.. dependency");

    // Use the committed checkout lockfile and .npmrc so the paired layout
    // exercises the documented reproducible install command, not a fresh
    // resolution. npm never packs .npmrc, so copy it beside the lockfile.
    copyFileSync(
      join(PROVIDER_DIR, "package-lock.json"),
      join(pairedProvider, "package-lock.json"),
    );
    copyFileSync(join(PROVIDER_DIR, ".npmrc"), join(pairedProvider, ".npmrc"));
    await run("npm", ["ci"], { cwd: pairedProvider });
    const pairedFacade = join(
      pairedProvider,
      "node_modules",
      "opencode-acp-client",
    );
    assertExists(join(pairedFacade, "dist", "vibe", "index.js"), "paired facade entry");
    assertExists(join(pairedFacade, "LICENSE"), "paired facade LICENSE");
    assertExists(join(pairedFacade, "NOTICE"), "paired facade NOTICE");
    if (lstatSync(pairedFacade).isSymbolicLink()) {
      throw new Error("smoke-packed: paired facade must be a package copy, not a symlink");
    }
    console.log("  ok: paired facade installed as a package copy");
    assertExists(
      join(pairedProvider, "node_modules", "@opencode", "plugin", "package.json"),
      "paired provider runtime dependency @opencode/plugin",
    );

    const pairedImport = await runCapture(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import { createRequire } from 'node:module'; " +
          "import { readFileSync, realpathSync } from 'node:fs'; " +
          "import { resolve } from 'node:path'; " +
          "const req = createRequire(process.cwd() + '/package.json'); " +
          "const resolved = req.resolve('opencode-acp-client/vibe'); " +
          "const real = realpathSync(resolved); " +
          "const expected = resolve(process.cwd(), 'node_modules', 'opencode-acp-client'); " +
          "if (!real.startsWith(expected)) throw new Error('facade resolved outside provider copy: ' + real); " +
          "const pkg = JSON.parse(readFileSync(expected + '/package.json', 'utf8')); " +
          "if (pkg.name !== 'opencode-acp-client') throw new Error('unexpected facade package ' + pkg.name); " +
          "const m = await import('./dist/index.js'); " +
          "if (m.default === undefined || m.default === null) throw new Error('provider default export missing'); " +
          "console.log('provider import ok: ' + typeof m.default + ' facade ' + pkg.name + '@' + pkg.version);",
      ],
      { cwd: pairedProvider },
    );
    const trimmedImport = pairedImport.trim().split(/\r?\n/).at(-1) ?? pairedImport.trim();
    if (!trimmedImport.startsWith("provider import ok:")) {
      throw new Error(`smoke-packed: paired provider import failed:\n${pairedImport}`);
    }
    console.log(`  ok: ${trimmedImport}`);

    console.log(
      "smoke-packed: PASS (internal packed-package and paired-checkout layout; not a registry publication test)",
    );
  } finally {
    if (!process.argv.includes("--keep")) {
      rmSync(work, { recursive: true, force: true });
    } else {
      console.log(`smoke-packed: kept workdir ${work}`);
    }
  }
}

await main();
