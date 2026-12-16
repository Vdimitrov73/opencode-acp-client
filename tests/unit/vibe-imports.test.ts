/**
 * Import-graph enforcement for the reusable core facade (plan
 * 20261124-opencode-vibe-plugin, w3-core-extraction).
 *
 * The lock is: no module reachable from src/vibe/index.ts may import src/cli
 * (src/tui was removed with the terminal UI; the specifier check still flags
 * any resurrected tui/ import). ESLint carries mandate rules only, so
 * this test is the SOLE automated enforcement and therefore covers BOTH
 * directories.
 *
 * The walker is validated against a synthetic negative-control fixture
 * (created in a temp directory, removed afterwards) importing ./tui and
 * ./cli paths, so a broken parser cannot make the facade check pass
 * vacuously.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createVibeAgent, installReapOnlyGuard } from "../../src/vibe/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ENTRY = join(ROOT, "src", "vibe", "index.ts");

const SPECIFIER_PATTERNS = [
  /\bfrom\s+["']([^"']+)["']/g,
  /\bimport\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
];

interface WalkResult {
  readonly reachable: readonly string[];
  /** Reachable files under src/cli. */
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
      if (relativeTarget.startsWith("src/cli/")) {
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
    expect(manifest).toMatchObject({
      name: "vibe-acp-client",
      exports: { "./vibe": "./dist/vibe/index.js" },
    });
  });

  it("exports the locked facade functions", () => {
    expect(typeof createVibeAgent).toBe("function");
    expect(typeof installReapOnlyGuard).toBe("function");
  });

  it("reaches no module under src/cli", () => {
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
    const controlDir = mkdtempSync(join(ROOT, "tests", ".control-"));
    try {
      mkdirSync(join(controlDir, "tui"), { recursive: true });
      mkdirSync(join(controlDir, "cli"), { recursive: true });
      writeFileSync(join(controlDir, "tui", "thing.ts"), "export const tuiThing = 1;\n");
      writeFileSync(join(controlDir, "cli", "thing.ts"), "export const cliThing = 1;\n");
      const entry = join(controlDir, "entry.ts");
      writeFileSync(
        entry,
        'import { tuiThing } from "./tui/thing.js";\n' +
          'import { cliThing } from "./cli/thing.js";\n' +
          "export const control = [tuiThing, cliThing];\n",
      );

      const result = walk(entry);
      const reached = new Set(result.reachable.map(relativeToRoot));
      const entryRel = relativeToRoot(entry);
      expect(reached.has(entryRel)).toBe(true);
      expect([...reached].some((file) => file.endsWith("tui/thing.ts"))).toBe(true);
      expect([...reached].some((file) => file.endsWith("cli/thing.ts"))).toBe(true);
      expect(result.forbiddenSpecifiers.some((s) => s.includes("./tui/thing.js"))).toBe(true);
      expect(result.forbiddenSpecifiers.some((s) => s.includes("./cli/thing.js"))).toBe(true);
    } finally {
      rmSync(controlDir, { recursive: true, force: true });
    }
  });
});
