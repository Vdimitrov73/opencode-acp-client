import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/audit-mandate.mjs",
);

interface AuditResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function rootManifest(): Record<string, unknown> {
  return {
    name: "audit-fixture",
    version: "0.0.0",
    type: "module",
    bin: { "opencode-acp-client": "dist/cli/main.js" },
    engines: { node: ">=22.19.0" },
    dependencies: {},
    devDependencies: {},
  };
}

function providerManifest(): Record<string, unknown> {
  return {
    name: "opencode-vibe-provider",
    version: "0.0.0",
    private: true,
    type: "module",
    engines: { node: ">=22.19.0" },
    dependencies: {
      "@opencode/client": "2.5.1",
      "@opencode/plugin": "^2.0.0",
      "opencode-acp-client": "file:..",
    },
    devDependencies: {
      "@ai-sdk/provider": "3.0.8",
      "@types/node": "^20.19.0",
      typescript: "^5.9.0",
      vitest: "^3.2.0",
    },
  };
}

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "audit-mandate-"));
  createdRoots.push(root);
  writeJson(join(root, "package.json"), rootManifest());
  writeJson(join(root, "package-lock.json"), {
    name: "audit-fixture",
    lockfileVersion: 3,
    packages: {},
  });
  mkdirSync(join(root, "opencode-vibe-provider"), { recursive: true });
  writeJson(join(root, "opencode-vibe-provider", "package.json"), providerManifest());
  writeJson(join(root, "opencode-vibe-provider", "package-lock.json"), {
    name: "opencode-vibe-provider",
    lockfileVersion: 3,
    packages: {},
  });
  return root;
}

function runAudit(root: string): Promise<AuditResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, "--root", root], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("mandate audit manifests", () => {
  it("accepts the root and allowlisted provider manifests", async () => {
    const result = await runAudit(makeProject());

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("mandate audit clean");
  });

  it("rejects an unapproved provider dependency", async () => {
    const root = makeProject();
    const manifestPath = join(root, "opencode-vibe-provider", "package.json");
    const manifest = providerManifest();
    manifest["dependencies"] = {
      ...(manifest["dependencies"] as Record<string, string>),
      "left-pad": "1.3.0",
    };
    writeJson(manifestPath, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "opencode-vibe-provider/package.json: dependencies.left-pad is not on the dependency allowlist",
    );
  });

  it("rejects a provider engines.node floor below 22", async () => {
    const root = makeProject();
    const manifestPath = join(root, "opencode-vibe-provider", "package.json");
    const manifest = providerManifest();
    manifest["engines"] = { node: ">=20" };
    writeJson(manifestPath, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'opencode-vibe-provider/package.json: engines.node must require >=22 (found ">=20")',
    );
  });
});
