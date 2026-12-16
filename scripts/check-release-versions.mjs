#!/usr/bin/env node
/**
 * Release version gate (`npm run check:versions`).
 *
 * Distribution is a Git checkout of two private packages, so a version skew is
 * invisible to a registry. This gate turns it into a CI failure by comparing
 * the five places the release number is recorded:
 *   1. package.json                                version
 *   2. opencode-vibe-provider/package.json         version
 *   3. package-lock.json                           packages[""].version
 *   4. opencode-vibe-provider/package-lock.json    packages[""].version
 *   5. the provider lock's record of the local root package: packages[".."]
 *      .version when the lock was written in link mode, otherwise
 *      packages["node_modules/opencode-acp-client"].version. The committed
 *      opencode-vibe-provider/.npmrc sets install-links=true, so npm records
 *      the root as a package copy and never writes a ".." entry.
 *
 * A release tag (argv[2], else CI_COMMIT_TAG) that matches ^v\d+\.\d+\.\d+$
 * must equal "v" + version. Other tags are ignored: only release tags carry
 * the release number.
 *
 * Exit codes: 0 consistent, 1 mismatch.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT_LOCK = "package-lock.json";
const PROVIDER = "opencode-vibe-provider";
const PROVIDER_MANIFEST = `${PROVIDER}/package.json`;
const PROVIDER_LOCK = `${PROVIDER}/package-lock.json`;
const PROVIDER_COPY_ENTRY = "node_modules/opencode-acp-client";
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+$/;

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relativePath), "utf8"));
}

function localRootVersion(providerLock) {
  const packages = providerLock.packages ?? {};
  const linked = packages[".."];
  if (linked !== undefined) {
    return { label: `${PROVIDER_LOCK} packages[".."].version`, value: linked.version };
  }
  return {
    label: `${PROVIDER_LOCK} packages["${PROVIDER_COPY_ENTRY}"].version`,
    value: packages[PROVIDER_COPY_ENTRY]?.version,
  };
}

function main() {
  const rootManifest = readJson("package.json");
  const providerManifest = readJson(PROVIDER_MANIFEST);
  const rootLock = readJson(ROOT_LOCK);
  const providerLock = readJson(PROVIDER_LOCK);

  const checks = [
    { label: "package.json version", value: rootManifest.version },
    { label: `${PROVIDER_MANIFEST} version`, value: providerManifest.version },
    { label: `${ROOT_LOCK} packages[""].version`, value: rootLock.packages?.[""]?.version },
    {
      label: `${PROVIDER_LOCK} packages[""].version`,
      value: providerLock.packages?.[""]?.version,
    },
    localRootVersion(providerLock),
  ];

  const mismatches = [];
  const expected = checks[0].value;
  if (typeof expected !== "string" || expected.length === 0) {
    mismatches.push("package.json version is missing");
  }
  for (const check of checks.slice(1)) {
    if (check.value !== expected) {
      mismatches.push(`${check.label} is ${check.value ?? "(missing)"}, expected ${expected}`);
    }
  }

  const tag = process.argv[2] ?? process.env.CI_COMMIT_TAG ?? "";
  if (tag !== "" && RELEASE_TAG_RE.test(tag) && tag !== `v${expected}`) {
    mismatches.push(`release tag ${tag} does not match v${expected}`);
  }

  if (mismatches.length > 0) {
    console.error("check-release-versions: versions disagree");
    for (const check of checks) {
      console.error(`  ${check.label} = ${check.value ?? "(missing)"}`);
    }
    for (const mismatch of mismatches) {
      console.error(`  mismatch: ${mismatch}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`check-release-versions: ${checks.length} records agree on ${expected}`);
}

main();
