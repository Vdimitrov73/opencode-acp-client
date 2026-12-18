#!/usr/bin/env node
/**
 * Release version and identity gate (`npm run check:versions`).
 *
 * Checks the five places the release number is recorded:
 *   1. package.json                                version
 *   2. opencode-vibe-provider/package.json         version
 *   3. package-lock.json                           packages[""].version
 *   4. opencode-vibe-provider/package-lock.json    packages[""].version
 *   5. the provider lock's registry record of the facade:
 *      packages["node_modules/vibe-acp-client"].version
 *
 * It also checks package identities and publication state:
 *   - root manifest/lock name: vibe-acp-client (public, never "private": true)
 *   - provider manifest/lock name: opencode-vibe-provider (public, never
 *     "private": true)
 *   - provider dependency on vibe-acp-client is a caret semver range that the
 *     root version satisfies, the locked facade version satisfies it, and the
 *     lock resolves the facade tarball from registry.npmjs.org.
 *
 * It also rejects stale version pins in the user-facing docs: release tags,
 * caret dependency ranges and package pins must all name the current version,
 * so an old vX.Y.Z instruction cannot survive a release bump.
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
const ROOT_NAME = "vibe-acp-client";
const PROVIDER_NAME = "opencode-vibe-provider";
const ROOT_LOCK = "package-lock.json";
const PROVIDER = "opencode-vibe-provider";
const PROVIDER_MANIFEST = `${PROVIDER}/package.json`;
const PROVIDER_LOCK = `${PROVIDER}/package-lock.json`;
const PROVIDER_COPY_ENTRY = `node_modules/${ROOT_NAME}`;
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+$/;
const CARET_RANGE_RE = /^\^\d+\.\d+\.\d+$/;
const DOC_VERSION_FILES = [
  "README.md",
  "opencode-vibe-provider/README.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
  "docs/development.md",
  "docs/troubleshooting.md",
  "docs/vibe-provider.md",
  "docs/distribution.md",
];
const DOC_VERSION_PATTERNS = [
  { label: "release tag", re: /(?<![-\w/])v(\d+\.\d+\.\d+)\b/g },
  {
    label: "package pin",
    re: /(?:vibe-acp-client|opencode-vibe-provider)@\^?(\d+\.\d+\.\d+)\b/g,
  },
  { label: "caret range", re: /(?<![@\w/])\^(\d+\.\d+\.\d+)\b/g },
];

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(REPO_ROOT, relativePath), "utf8"));
}

function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (match === null) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function satisfiesCaret(range, version) {
  if (!CARET_RANGE_RE.test(range)) return false;
  const minimum = parseVersion(range.slice(1));
  const candidate = parseVersion(version);
  if (minimum === null || candidate === null) return false;
  if (candidate.major !== minimum.major) return false;
  if (minimum.major > 0) {
    return (
      candidate.minor > minimum.minor ||
      (candidate.minor === minimum.minor && candidate.patch >= minimum.patch)
    );
  }
  if (candidate.minor !== minimum.minor) return false;
  return candidate.patch >= minimum.patch;
}

function providerFacadeRecord(providerLock) {
  const packages = providerLock.packages ?? {};
  const entry = packages[PROVIDER_COPY_ENTRY];
  return {
    label: `${PROVIDER_LOCK} packages["${PROVIDER_COPY_ENTRY}"]`,
    entry,
    version: entry?.version,
  };
}

function checkDocumentedVersions(expected, problems) {
  for (const relativePath of DOC_VERSION_FILES) {
    let text;
    try {
      text = readFileSync(join(REPO_ROOT, relativePath), "utf8");
    } catch {
      problems.push(`cannot read ${relativePath} for the documented-version check`);
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const { label, re } of DOC_VERSION_PATTERNS) {
        re.lastIndex = 0;
        for (const match of line.matchAll(re)) {
          const documented = match[1];
          if (documented !== expected) {
            problems.push(
              `${relativePath}:${index + 1} ${label} pins ${documented}, expected ${expected}`,
            );
          }
        }
      }
    }
  }
}

function main() {
  const problems = [];
  const rootManifest = readJson("package.json");
  const providerManifest = readJson(PROVIDER_MANIFEST);
  const rootLock = readJson(ROOT_LOCK);
  const providerLock = readJson(PROVIDER_LOCK);

  const facade = providerFacadeRecord(providerLock);
  const checks = [
    { label: "package.json version", value: rootManifest.version },
    { label: `${PROVIDER_MANIFEST} version`, value: providerManifest.version },
    { label: `${ROOT_LOCK} packages[""].version`, value: rootLock.packages?.[""]?.version },
    {
      label: `${PROVIDER_LOCK} packages[""].version`,
      value: providerLock.packages?.[""]?.version,
    },
    {
      label: `${facade.label}.version`,
      value: facade.version,
    },
  ];

  const expected = checks[0].value;
  if (typeof expected !== "string" || parseVersion(expected) === null) {
    problems.push(`package.json version is missing or not semver: ${String(expected)}`);
  }
  for (const check of checks.slice(1)) {
    if (check.value !== expected) {
      problems.push(`${check.label} is ${check.value ?? "(missing)"}, expected ${expected}`);
    }
  }

  const identities = [
    ["package.json name", rootManifest.name, ROOT_NAME],
    [`${ROOT_LOCK} name`, rootLock.name, ROOT_NAME],
    [`${ROOT_LOCK} packages[""].name`, rootLock.packages?.[""]?.name, ROOT_NAME],
    [`${PROVIDER_MANIFEST} name`, providerManifest.name, PROVIDER_NAME],
    [`${PROVIDER_LOCK} name`, providerLock.name, PROVIDER_NAME],
    [`${PROVIDER_LOCK} packages[""].name`, providerLock.packages?.[""]?.name, PROVIDER_NAME],
  ];
  for (const [label, actual, expectedName] of identities) {
    if (actual !== expectedName) {
      problems.push(`${label} is ${String(actual)}, expected ${expectedName}`);
    }
  }
  if (rootManifest.private === true) {
    problems.push("package.json must not set private: true");
  }
  if (providerManifest.private === true) {
    problems.push(`${PROVIDER_MANIFEST} must not set private: true`);
  }

  const facadeSpec = providerManifest.dependencies?.[ROOT_NAME];
  if (typeof facadeSpec !== "string" || facadeSpec.length === 0) {
    problems.push(`${PROVIDER_MANIFEST} dependencies.${ROOT_NAME} is missing`);
  } else if (!CARET_RANGE_RE.test(facadeSpec)) {
    problems.push(
      `${PROVIDER_MANIFEST} dependencies.${ROOT_NAME} must be a caret semver range, found ${facadeSpec}`,
    );
  } else {
    if (!satisfiesCaret(facadeSpec, expected)) {
      problems.push(`root version ${String(expected)} does not satisfy ${facadeSpec}`);
    }
    if (typeof facade.version !== "string" || !satisfiesCaret(facadeSpec, facade.version)) {
      problems.push(
        `${facade.label}.version ${String(facade.version)} does not satisfy ${facadeSpec}`,
      );
    }
    const resolved = facade.entry?.resolved;
    const expectedTarball = `https://registry.npmjs.org/${ROOT_NAME}/-/${ROOT_NAME}-${String(facade.version)}.tgz`;
    if (typeof resolved !== "string" || !resolved.startsWith("https://registry.npmjs.org/")) {
      problems.push(
        `${PROVIDER_LOCK} facade entry must resolve from the npm registry (found ${String(resolved)})`,
      );
    } else if (resolved !== expectedTarball) {
      problems.push(
        `${PROVIDER_LOCK} facade tarball is ${resolved}, expected ${expectedTarball}`,
      );
    }
  }

  const unexpectedFacade = Object.keys(providerLock.packages ?? {}).find(
    (key) =>
      key !== PROVIDER_COPY_ENTRY &&
      key !== ".." &&
      key.startsWith("node_modules/") &&
      /(?:^|\/)vibe-acp-client$/.test(key) === false &&
      key.includes("acp-client"),
  );
  if (unexpectedFacade !== undefined) {
    problems.push(`${PROVIDER_LOCK} still contains an unexpected facade entry ${unexpectedFacade}`);
  }

  if (typeof expected === "string" && parseVersion(expected) !== null) {
    checkDocumentedVersions(expected, problems);
  }

  const tag = process.argv[2] ?? process.env.CI_COMMIT_TAG ?? "";
  if (tag !== "" && RELEASE_TAG_RE.test(tag) && tag !== `v${expected}`) {
    problems.push(`release tag ${tag} does not match v${expected}`);
  }

  if (problems.length > 0) {
    console.error("check-release-versions: FAILED");
    for (const check of checks) {
      console.error(`  ${check.label} = ${check.value ?? "(missing)"}`);
    }
    for (const problem of problems) {
      console.error(`  mismatch: ${problem}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`check-release-versions: ${checks.length} records agree on ${expected}`);
  console.log(
    `check-release-versions: ${ROOT_NAME} (public) and ${PROVIDER_NAME} (public, ${facadeSpec}) verified`,
  );
}

main();
