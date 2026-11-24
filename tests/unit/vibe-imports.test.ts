/**
 * Import-graph enforcement for the reusable core facade (plan
 * 20261124-opencode-vibe-plugin, w3-core-extraction).
 *
 * The lock is: no module reachable from src/vibe/index.ts may import src/tui or
 * src/cli. ESLint carries mandate rules only (no import-direction rules), so
 * this test is the SOLE automated enforcement and therefore covers BOTH
 * directories.
 *
 * The walker is validated against a negative control (src/app.ts, which does
 * import src/tui and src/cli) so a broken parser cannot make the facade check
 * pass vacuously.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createVibeAgent, installReapOnlyGuard } from "../../src/vibe/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENTRY = join(ROOT, "src", "vibe", "index.ts");
const CONTROL = join(ROOT, "src", "app.ts");

const SPECIFIER_PATTERNS = [
  /\bfrom\s+["']([^"']+)["']/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
];

interface WalkResult {
  readonly reachable: readonly string[];
  /** Reachable files under src/tui or src/cli. */
  readonly forbiddenFiles: readonly string[];
  /** Import specifiers inside reachable files that point at tui/ or cli/. */
  readonly forbiddenSpecifiers: readonly string[];
  readonly parents: ReadonlyMap<string, string | null>;
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

function relativeToRoot(file: string): string {
  return toPosix(relative(ROOT, file));
}

/** Removes comments so doc prose cannot be mistaken for an import. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function collectSpecifiers(source: string): string[] {
  const text = stripComments(source);
  const specifiers: string[] = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) specifiers.push(specifier);
    }
  }
  return specifiers;
}

/** Resolves a relative specifier to a .ts/.tsx source file, or null. */
function resolveSpecifier(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates: string[] = [];
  if (specifier.endsWith(".js")) {
    const stem = base.slice(0, -".js".length);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (extname(specifier) === "") {
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      join(base, "index.ts"),
      join(base, "index.tsx"),
    );
  } else {
    candidates.push(base);
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function walk(entry: string): WalkResult {
  const reachable: string[] = [];
  const forbiddenFiles: string[] = [];
  const forbiddenSpecifiers: string[] = [];
  const parents = new Map<string, string | null>([[entry, null]]);
  const queue: string[] = [entry];

  while (queue.length > 0) {
    const file = queue.shift() as string;
    reachable.push(file);
    const source = readFileSync(file, "utf8");
    for (const specifier of collectSpecifiers(source)) {
      if (/(^|\/)(tui|cli)\//.test(specifier)) {
        forbiddenSpecifiers.push(`${relativeToRoot(file)} -> ${specifier}`);
      }
      const target = resolveSpecifier(file, specifier);
      if (target === null || parents.has(target)) continue;
      parents.set(target, file);
      queue.push(target);
      const relativeTarget = relativeToRoot(target);
      if (relativeTarget.startsWith("src/tui/") || relativeTarget.startsWith("src/cli/")) {
        forbiddenFiles.push(target);
      }
    }
  }

  return { reachable, forbiddenFiles, forbiddenSpecifiers, parents };
}

/** Entry -> ... -> offender, for a readable failure message. */
function chainTo(result: WalkResult, offender: string): string[] {
  const chain: string[] = [];
  let current: string | null | undefined = offender;
  while (current !== null && current !== undefined) {
    chain.unshift(relativeToRoot(current));
    current = result.parents.get(current) ?? null;
  }
  return chain;
}

describe("src/vibe import graph", () => {
  it("has the package export target declared in package.json", () => {
    expect(existsSync(ENTRY)).toBe(true);
    const manifest: unknown = JSON.parse(
      readFileSync(join(ROOT, "package.json"), "utf8"),
    );
    expect(manifest).toMatchObject({ exports: { "./vibe": "./dist/vibe/index.js" } });
  });

  it("exports the locked facade functions", () => {
    expect(typeof createVibeAgent).toBe("function");
    expect(typeof installReapOnlyGuard).toBe("function");
  });

  it("reaches no module under src/tui or src/cli", () => {
    const result = walk(ENTRY);

    // The walk itself must be non-vacuous: these modules are on the path.
    const reached = new Set(result.reachable.map(relativeToRoot));
    expect(reached.has("src/vibe/index.ts")).toBe(true);
    for (const required of [
      "src/process/manager.ts",
      "src/acp/client.ts",
      "src/session/manager.ts",
      "src/state/store.ts",
      "src/permissions/manager.ts",
    ]) {
      expect(reached.has(required)).toBe(true);
    }

    const chain = result.forbiddenFiles.map((file) => chainTo(result, file));
    expect(result.forbiddenSpecifiers).toEqual([]);
    expect(chain).toEqual([]);
  });

  it("detects tui and cli imports in a control entry (walker sanity check)", () => {
    const result = walk(CONTROL);
    const offenders = new Set(result.forbiddenFiles.map(relativeToRoot));

    expect(offenders.has("src/tui/shell/plain.ts")).toBe(true);
    expect(offenders.has("src/cli/app-root.tsx")).toBe(true);

    // The diagnostic chain starts at the control entry.
    const chain = chainTo(
      result,
      result.forbiddenFiles.find(
        (file) => relativeToRoot(file) === "src/tui/shell/plain.ts",
      ) ?? CONTROL,
    );
    expect(chain[0]).toBe("src/app.ts");
  });
});
