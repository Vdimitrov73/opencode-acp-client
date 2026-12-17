#!/usr/bin/env node
/**
 * Packed-package smoke test (N11, Linux/CI).
 *
 * Packs the public root package and provider package, then verifies:
 *   1. both tarballs carry the required LICENSE and NOTICE files;
 *   2. the packed root tarball installs with --omit=dev --ignore-scripts and
 *      its CLI runs --check against the fake agent;
 *   3. the packed provider tarball installs independently in a clean temp
 *      directory with --omit=dev --ignore-scripts, pulls its published
 *      "vibe-acp-client" caret semver dependency from registry.npmjs.org,
 *      resolves the facade, and imports cleanly.
 *
 * Node builtins only; requires `npm` and `tar` on PATH.
 */

import { spawn } from "node:child_process";
import {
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

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

async function main() {
  console.log("smoke-packed: packed-package smoke (root and provider tarballs)");
  const work = mkdtempSync(join(tmpdir(), "vibe-agent-smoke-"));
  console.log(`smoke-packed: workdir ${work}`);
  try {
    const rootManifest = readJson(join(REPO_ROOT, "package.json"));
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
        "package/bin/vibe-acp-client.js",
      ],
      "root tarball",
    );
    const rootBinEntries = [...rootEntries].filter((entry) =>
      entry.startsWith("package/bin/"),
    );
    if (
      rootBinEntries.length !== 1 ||
      rootBinEntries[0] !== "package/bin/vibe-acp-client.js"
    ) {
      throw new Error(
        `smoke-packed: root tarball bin contents are unexpected: ${rootBinEntries.join(", ")}`,
      );
    }
    const providerEntries = await listTarball(providerTgz);
    assertTarEntries(
      providerEntries,
      [
        "package/LICENSE",
        "package/NOTICE",
        "package/README.md",
        "package/dist/index.js",
        "package/dist/tui.js",
        "package/dist/bridge.mjs",
        "package/skills/vibe-agent-host-tools/SKILL.md",
      ],
      "provider tarball",
    );

    // --- root package: install the tarball and run the installed CLI ------
    const rootInstall = await freshInstallDir(work, "root-install");
    await run("npm", [
      "install",
      "--prefix",
      rootInstall,
      "--omit=dev",
      "--ignore-scripts",
      rootTgz,
    ]);
    const rootPkg = join(rootInstall, "node_modules", "vibe-acp-client");
    assertExists(join(rootPkg, "dist", "cli", "main.js"), "installed CLI entry");
    assertExists(join(rootPkg, "dist", "vibe", "index.js"), "installed facade entry");
    assertExists(join(rootPkg, "bin", "vibe-acp-client.js"), "installed bin launcher");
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
      [
        join(rootPkg, "bin", "vibe-acp-client.js"),
        "--check",
        "--vibe-acp",
        FAKE_AGENT,
      ],
      { cwd: rootInstall },
    );
    if (!checkOut.includes("result: ok")) {
      throw new Error(`smoke-packed: installed --check did not report ok:\n${checkOut}`);
    }
    console.log("  ok: installed CLI --check against the fake agent (result: ok)");

    // --- provider package: clean install pulls vibe-acp-client from npm -----
    const providerInstall = await freshInstallDir(work, "provider-install");
    await run("npm", [
      "install",
      "--prefix",
      providerInstall,
      "--omit=dev",
      "--ignore-scripts",
      providerTgz,
    ]);
    const installedProvider = join(
      providerInstall,
      "node_modules",
      "opencode-vibe-provider",
    );
    assertExists(join(installedProvider, "dist", "index.js"), "installed provider entry");
    assertExists(join(installedProvider, "dist", "tui.js"), "installed TUI entry");
    assertExists(join(installedProvider, "dist", "bridge.mjs"), "installed bridge script");
    assertExists(
      join(installedProvider, "skills", "vibe-agent-host-tools", "SKILL.md"),
      "installed bundled host-tools skill",
    );
    assertExists(join(installedProvider, "LICENSE"), "installed provider LICENSE");
    assertExists(join(installedProvider, "NOTICE"), "installed provider NOTICE");
    assertExists(
      join(providerInstall, "node_modules", "@opencode", "plugin", "package.json"),
      "provider runtime dependency @opencode/plugin",
    );

    const installedManifest = readJson(join(installedProvider, "package.json"));
    if (installedManifest.private === true) {
      throw new Error("smoke-packed: installed provider must not be private");
    }
    const expectedFacadeRange = `^${installedManifest.version}`;
    if (installedManifest.dependencies?.["vibe-acp-client"] !== expectedFacadeRange) {
      throw new Error(
        `smoke-packed: provider must declare "vibe-acp-client": "${expectedFacadeRange}"`,
      );
    }

    const facadeInstall = join(providerInstall, "node_modules", "vibe-acp-client");
    assertExists(join(facadeInstall, "dist", "vibe", "index.js"), "installed facade entry");
    assertExists(join(facadeInstall, "LICENSE"), "installed facade LICENSE");
    assertExists(join(facadeInstall, "NOTICE"), "installed facade NOTICE");
    if (lstatSync(installedProvider).isSymbolicLink()) {
      throw new Error("smoke-packed: installed provider must be a package copy");
    }
    if (lstatSync(facadeInstall).isSymbolicLink()) {
      throw new Error("smoke-packed: installed facade must be a package copy");
    }
    const facadeManifest = readJson(join(facadeInstall, "package.json"));
    if (facadeManifest.name !== "vibe-acp-client") {
      throw new Error(`smoke-packed: unexpected facade package ${String(facadeManifest.name)}`);
    }
    if (facadeManifest.version !== rootManifest.version) {
      throw new Error(
        `smoke-packed: installed facade version ${String(facadeManifest.version)} does not match root ${String(rootManifest.version)}`,
      );
    }
    const installLock = readJson(join(providerInstall, "package-lock.json"));
    const lockedFacade = installLock.packages?.["node_modules/vibe-acp-client"];
    const expectedTarball = `https://registry.npmjs.org/vibe-acp-client/-/vibe-acp-client-${String(facadeManifest.version)}.tgz`;
    if (lockedFacade?.resolved !== expectedTarball) {
      throw new Error(
        `smoke-packed: facade did not resolve from registry.npmjs.org (found ${String(lockedFacade?.resolved)})`,
      );
    }
    console.log(
      `  ok: provider installed vibe-acp-client@${String(facadeManifest.version)} from registry.npmjs.org`,
    );

    const providerImport = await runCapture(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import { createRequire } from 'node:module'; " +
          "import { readFileSync, realpathSync } from 'node:fs'; " +
          "import { resolve } from 'node:path'; " +
          "const req = createRequire(process.cwd() + '/package.json'); " +
          "const resolved = req.resolve('vibe-acp-client/vibe'); " +
          "const real = realpathSync(resolved); " +
          `const expected = resolve(${JSON.stringify(facadeInstall)}); ` +
          "if (!real.startsWith(expected)) throw new Error('facade resolved outside installed copy: ' + real); " +
          `const pkg = JSON.parse(readFileSync(${JSON.stringify(join(facadeInstall, "package.json"))}, 'utf8')); ` +
          "if (pkg.name !== 'vibe-acp-client') throw new Error('unexpected facade package ' + pkg.name); " +
          "if (pkg.version !== " + JSON.stringify(installedManifest.version) + ") throw new Error('unexpected facade version ' + pkg.version); " +
          "const m = await import('./dist/index.js'); " +
          "if (m.default === undefined || m.default === null) throw new Error('provider default export missing'); " +
          "const t = await import('./dist/tui.js'); " +
          "if (t.default === undefined || t.default === null || typeof t.default.setup !== 'function') throw new Error('TUI default export missing'); " +
          "console.log('provider import ok: ' + typeof m.default + ' facade ' + pkg.name + '@' + pkg.version + ' tui ' + typeof t.default.setup);",
      ],
      { cwd: installedProvider },
    );
    const trimmedImport = providerImport.trim().split(/\r?\n/).at(-1) ?? providerImport.trim();
    if (!trimmedImport.startsWith("provider import ok:")) {
      throw new Error(`smoke-packed: provider import failed:\n${providerImport}`);
    }
    console.log(`  ok: ${trimmedImport}`);

    console.log(
      "smoke-packed: PASS (root and provider tarballs installed cleanly with registry dependencies)",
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
