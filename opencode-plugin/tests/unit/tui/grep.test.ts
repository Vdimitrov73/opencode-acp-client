import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TUI_DIR = join(PLUGIN_ROOT, "src", "tui");
const ACTIVITY_DIR = join(PLUGIN_ROOT, "src", "activity");

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { recursive: true }) as string[];
  return entries
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .map((name) => join(dir, name));
}

const HOST_ALLOWED_SPECIFIERS = new Set([
  // Host-rewritten entry; the only runtime SDK import in this subtree.
  "@opencode/plugin/tui",
  // Host-rewritten Solid runtime and the JSX runtime used by tsc.
  "solid-js",
  "@opentui/solid",
  "@opentui/solid/jsx-runtime",
  // Types only (ScrollBoxRenderable).
  "@opentui/core",
]);

const FORBIDDEN: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: "root-facade-import", re: /(?:from|import\s*\()\s*["']opencode-acp-client/ },
  { id: "root-plugin-import", re: /from\s+["']@opencode\/plugin["']/ },
  { id: "child-process", re: /\bnode:child_process\b|\bchild_process\b/ },
  { id: "spawn", re: /\bspawn\s*\(/ },
  { id: "exec", re: /\bexec(?:File|FileSync|Sync)?\s*\(/ },
  { id: "network-module", re: /\bnode:(?:net|http|https|dgram|tls)\b/ },
  { id: "listen", re: /\blisten\s*\(/ },
  { id: "fs-write", re: /\b(?:writeFile|writeFileSync|createWriteStream|appendFile)\b/ },
  { id: "durable-storage", re: /\bstorage\.store\b/ },
  { id: "panel-focus", re: /\.focus\s*\(/ },
  { id: "thought-content", re: /\b(?:thought|thinking|agent_thought|reasoning_text)\b/i },
];

describe("src/tui source invariants", () => {
  const files = sourceFiles(TUI_DIR);

  it("has the expected TUI modules", () => {
    const names = files.map((file) => file.slice(TUI_DIR.length + 1));
    expect(names).toEqual(
      expect.arrayContaining(["index.ts", "client.ts", "panel.tsx", "view.ts", "model.ts", "types.ts"]),
    );
  });

  it("imports only host-rewritten modules, relative files and types", () => {
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const specifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
      for (const specifier of specifiers) {
        if (specifier === undefined) continue;
        if (specifier.startsWith(".")) continue;
        expect(HOST_ALLOWED_SPECIFIERS.has(specifier), `${file} imports ${specifier}`).toBe(true);
      }
    }
  });

  it("contains no process, network, spawn, write, durable-storage or focus path", () => {
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const pattern of FORBIDDEN) {
        expect(
          pattern.re.test(source),
          `${file} matches forbidden pattern ${pattern.id}`,
        ).toBe(false);
      }
    }
  });

  it("has no thought-content field names and renders reasoning as a boolean", () => {
    const all = files.map((file) => readFileSync(file, "utf8")).join("\n");
    expect(all).not.toMatch(/reasoning_activity[^\n]*text/i);
    const model = readFileSync(join(TUI_DIR, "model.ts"), "utf8");
    expect(model).toContain("event.active === true");
    const view = readFileSync(join(TUI_DIR, "view.ts"), "utf8");
    expect(view).toContain("Reasoning");
  });
});

describe("src/activity and src/tui never persist activity", () => {
  it("contains no storage.store or filesystem writes", () => {
    for (const file of [...sourceFiles(ACTIVITY_DIR), ...sourceFiles(TUI_DIR)]) {
      const source = readFileSync(file, "utf8");
      expect(source, `${file} uses storage.store`).not.toMatch(/\bstorage\.store\b/);
      expect(source, `${file} writes to disk`).not.toMatch(
        /\b(?:writeFile|writeFileSync|createWriteStream|appendFile)\b/,
      );
    }
  });
});

describe("locked package layout", () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const tsconfig = readFileSync(join(PLUGIN_ROOT, "tsconfig.json"), "utf8");

  it("exposes the server and tui entries through exports only", () => {
    expect(pkg["exports"]).toEqual({
      ".": "./dist/index.js",
      "./tui": "./dist/tui/index.js",
    });
    // The top-level "tui"/"rpc" fields are not entrypoint resolvers in 2.4.1.
    expect(pkg["tui"]).toBeUndefined();
    expect(pkg["rpc"]).toBeUndefined();
  });

  it("keeps runtime dependencies unchanged and adds types-only devDependencies", () => {
    expect(pkg["dependencies"]).toEqual({
      // Any OpenCode v2 release: the pin is the major version, not a release.
      "@opencode/plugin": "^2.0.0",
      "opencode-acp-client": "file:..",
    });
    const devDependencies = pkg["devDependencies"] as Record<string, string>;
    for (const name of ["@opentui/core", "@opentui/solid", "solid-js"]) {
      expect(devDependencies[name]).toBeTypeOf("string");
    }
  });

  it("builds TSX with the proven react-jsx settings into dist/tui/index.js", () => {
    expect(tsconfig).toContain('"jsx": "react-jsx"');
    expect(tsconfig).toContain('"jsxImportSource": "@opentui/solid"');
    expect(tsconfig).toContain('"src/**/*.tsx"');
    expect(tsconfig).toContain('"outDir": "dist"');
  });

  it("keeps the server entry source untouched by the TUI subtree", () => {
    const entry = readFileSync(join(TUI_DIR, "index.ts"), "utf8");
    expect(entry).toContain('from "@opencode/plugin/tui"');
    expect(entry).not.toContain("opencode-acp-client");
    expect(existsSync(join(PLUGIN_ROOT, "src", "index.ts"))).toBe(true);
  });
});
