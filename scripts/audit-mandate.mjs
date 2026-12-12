#!/usr/bin/env node
/**
 * Mandate audit (npm run audit:mandate), required by plan revision 2 (critic F4)
 * and docs/architecture.md 9.4.
 *
 * Deterministic, offline check with two phases:
 *   1. source scan of src/, tests/, scripts/, bin/ and
 *      opencode-vibe-provider/src/ for forbidden patterns:
 *      direct Mistral API hosts/SDKs, API-key handling, Vibe credential reads,
 *      keyring modules, shell-string execution, network modules/servers.
 *      One narrow exception (Phase 2, R12/D2): the read-only ACP extension
 *      methods `_identity/read` and `_account/read` - and the budget field
 *      literals they decode - are permitted only in
 *      opencode-vibe-provider/src/billing.ts, which derives an in-memory
 *      balance and never logs, persists or forwards the raw answers;
 *   2. package.json manifest checks: dependency allowlist (docs/architecture.md
 *      5.1), ESM, engines.node >= 20, a dist/ bin entry, committed lockfile.
 *
 * Exit codes: 0 clean, 1 violations found, 2 internal error.
 *
 * Exemptions: a line containing "audit-mandate:allow" is skipped. That marker
 * exists only for decoy fixtures (for example a temp ~/.vibe/.env planted by a
 * unit test to prove it is never opened) and must carry a justification comment.
 * This file itself is excluded so its pattern list cannot match itself.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SELF_PATH = fileURLToPath(import.meta.url);
const SCAN_DIRS = [
  "src",
  "tests",
  "scripts",
  "bin",
  "opencode-vibe-provider/src",
];

/**
 * R12/D2 exception: account-metadata reads live in exactly one file. The
 * method literals and the decoded budget field names may not appear in
 * any other scanned source (tests under opencode-vibe-provider/tests are
 * not scanned sources; their fixtures are data, not production reads).
 */
const BILLING_FILE = "opencode-vibe-provider/src/billing.ts";
const BILLING_LITERAL_RE = /_(?:identity|account)\/read|paygEnabled|usagePercentage/;
const BILLING_ALLOWED_RE = new RegExp(
  `^${BILLING_FILE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
);

/**
 * Phase 3 (R15) bridge exception: `node:net` and a local `listen()` are
 * permitted only for the host-tool bridge's Unix-socket/named-pipe IPC
 * endpoint (no TCP, no network exposure) in these two files. Mirrored by
 * eslint.config.mjs (`bridgeRules`).
 */
const BRIDGE_FILES = new Set([
  "opencode-vibe-provider/src/bridge.ts",
  "opencode-vibe-provider/src/bridge.mjs",
]);
const SKIP_DIR_NAMES = new Set(["node_modules", "dist", "coverage", ".git"]);
const TEXT_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md"]);
const ALLOW_MARKER = "audit-mandate:allow";

const FORBIDDEN_PATTERNS = [
  { id: "mistral-api-host", re: /api\.mistral\.ai/i, message: "direct Mistral API host" },
  { id: "mistral-api-path", re: /mistral\.ai[\\/]api/i, message: "direct Mistral API endpoint" },
  { id: "mistral-sdk", re: /@mistralai\b/, message: "Mistral SDK dependency or import" },
  { id: "mistral-api-key", re: /\bMISTRAL_API_KEY\b/, message: "API key handling" },
  { id: "vibe-env-file", re: /\.vibe[\\/]\.env\b/, message: "read of the Vibe .env file" },
  { id: "vibe-home", re: /~[\\/]\.vibe\b/, message: "read of the Vibe home directory" },
  {
    id: "credential-store",
    re: /\b(?:keytar|keyring|libsecret|secret-tool)\b/,
    message: "credential store / keyring access",
  },
  {
    id: "shell-exec-sync",
    re: /\b(?:execSync|execFileSync)\s*\(/,
    message: "synchronous shell execution; use spawn with an argument array",
  },
  {
    id: "shell-exec-file",
    re: /(?:^|[^.\w])execFile\s*\(/,
    message: "shell execution; use spawn with an argument array",
  },
  {
    id: "shell-exec",
    re: /(?:^|[^.\w])exec\s*\(/,
    message: "shell execution; use spawn with an argument array",
  },
  { id: "network-module", re: /\bnode:(?:http|https|net)\b/, message: "network module" },
  {
    id: "network-import",
    re: /(?:from|import\s*\()\s*["'](?:http|https|net)["']/,
    message: "network client/server import",
  },
  { id: "network-listen", re: /\.listen\s*\(/, message: "network server listen() call" },
];

const DEPENDENCY_ALLOWLIST = {
  dependencies: new Set([
    "@agentclientprotocol/sdk",
    "diff",
    "zod",
  ]),
  devDependencies: new Set([
    "@types/node",
    "@typescript-eslint/eslint-plugin",
    "@typescript-eslint/parser",
    "eslint",
    "typescript",
    "vitest",
  ]),
};

function toDisplayPath(absolutePath) {
  return relative(PROJECT_ROOT, absolutePath).split(sep).join("/");
}

function collectFiles(absoluteDir, output) {
  let entries;
  try {
    entries = readdirSync(absoluteDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      collectFiles(join(absoluteDir, entry.name), output);
      continue;
    }
    if (!entry.isFile()) continue;
    const absolutePath = join(absoluteDir, entry.name);
    if (absolutePath === SELF_PATH) continue;
    if (!TEXT_EXTENSIONS.has(extname(entry.name))) continue;
    output.push(absolutePath);
  }
}

function scanSources() {
  const files = [];
  for (const dir of SCAN_DIRS) {
    collectFiles(join(PROJECT_ROOT, dir), files);
  }
  files.sort();

  const hits = [];
  let scannedBytes = 0;
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    scannedBytes += text.length;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.includes(ALLOW_MARKER)) continue;
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (
          (pattern.id === "network-module" ||
            pattern.id === "network-listen" ||
            pattern.id === "network-import") &&
          BRIDGE_FILES.has(toDisplayPath(file))
        ) {
          continue;
        }
        if (!pattern.re.test(line)) continue;
        hits.push({
          file: toDisplayPath(file),
          line: index + 1,
          id: pattern.id,
          message: pattern.message,
          text: line.trim(),
        });
      }
      if (
        BILLING_LITERAL_RE.test(line) &&
        !BILLING_ALLOWED_RE.test(toDisplayPath(file))
      ) {
        hits.push({
          file: toDisplayPath(file),
          line: index + 1,
          id: "billing-read-outside-allowlist",
          message:
            "account metadata reads (_identity/read, _account/read, budget fields) are permitted only in opencode-vibe-provider/src/billing.ts (R12/D2)",
          text: line.trim(),
        });
      }
    }
  }
  return { files, hits, scannedBytes };
}

function readManifest() {
  const manifestPath = join(PROJECT_ROOT, "package.json");
  if (!existsSync(manifestPath)) {
    throw new Error("package.json not found");
  }
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function checkManifest(manifest) {
  const failures = [];

  if (manifest.type !== "module") {
    failures.push('package.json: "type" must be "module" (ESM runtime is locked)');
  }

  const nodeRange = typeof manifest.engines?.node === "string" ? manifest.engines.node : "";
  const nodeMajor = /^>=\s*(\d+)/.exec(nodeRange);
  if (nodeMajor === null || Number(nodeMajor[1]) < 20) {
    failures.push(`package.json: engines.node must require >=20 (found "${nodeRange}")`);
  }

  const binTarget = manifest.bin?.["opencode-acp-client"];
  if (typeof binTarget !== "string" || !binTarget.startsWith("dist/")) {
    failures.push("package.json: bin.opencode-acp-client must point into dist/");
  }

  for (const field of Object.keys(DEPENDENCY_ALLOWLIST)) {
    const allowed = DEPENDENCY_ALLOWLIST[field];
    const declared = manifest[field] ?? {};
    for (const name of Object.keys(declared)) {
      if (!allowed.has(name)) {
        failures.push(`package.json: ${field}.${name} is not on the T07 dependency allowlist`);
      }
    }
  }

  if (!existsSync(join(PROJECT_ROOT, "package-lock.json"))) {
    failures.push("package-lock.json is missing; exact pins must be committed");
  }

  return failures;
}

function main() {
  const { files, hits, scannedBytes } = scanSources();
  const manifestFailures = checkManifest(readManifest());

  if (hits.length > 0) {
    for (const hit of hits) {
      process.stderr.write(
        `${hit.file}:${hit.line}: [${hit.id}] ${hit.message}\n  > ${hit.text}\n`,
      );
    }
  }
  for (const failure of manifestFailures) {
    process.stderr.write(`[manifest] ${failure}\n`);
  }

  const failures = hits.length + manifestFailures.length;
  if (failures > 0) {
    process.stderr.write(
      `mandate audit FAILED: ${failures} violation(s) in ${files.length} file(s)\n`,
    );
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `mandate audit clean: ${files.length} file(s), ${scannedBytes} bytes scanned; ` +
      "dependency allowlist, ESM, engines.node >= 20 and package-lock.json verified\n",
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(
    `mandate audit internal error: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 2;
}
