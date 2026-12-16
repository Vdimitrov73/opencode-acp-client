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
    name: "vibe-acp-client",
    version: "0.3.0",
    type: "module",
    bin: { "vibe-acp-client": "dist/cli/main.js" },
    files: ["dist/", "bin/", "README.md", "LICENSE", "NOTICE"],
    engines: { node: ">=22.19.0" },
    dependencies: {},
    devDependencies: {},
  };
}

function providerManifest(): Record<string, unknown> {
  return {
    name: "opencode-vibe-provider",
    version: "0.3.0",
    type: "module",
    files: ["dist/", "README.md", "LICENSE", "NOTICE"],
    engines: { node: ">=22.19.0" },
    dependencies: {
      "@opencode/client": "2.5.1",
      "@opencode/plugin": "^2.0.0",
      "vibe-acp-client": "^0.3.0",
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
  writeFileSync(join(root, "LICENSE"), "MIT\n", "utf8");
  writeFileSync(join(root, "NOTICE"), "vibe-acp-client\n", "utf8");
  writeJson(join(root, "package-lock.json"), {
    name: "vibe-acp-client",
    version: "0.3.0",
    lockfileVersion: 3,
    packages: {},
  });
  mkdirSync(join(root, "opencode-vibe-provider"), { recursive: true });
  writeJson(join(root, "opencode-vibe-provider", "package.json"), providerManifest());
  writeFileSync(join(root, "opencode-vibe-provider", "LICENSE"), "MIT\n", "utf8");
  writeFileSync(join(root, "opencode-vibe-provider", "NOTICE"), "opencode-vibe-provider\n", "utf8");
  writeJson(join(root, "opencode-vibe-provider", "package-lock.json"), {
    name: "opencode-vibe-provider",
    version: "0.3.0",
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

function writeRoot(root: string, manifest: Record<string, unknown>): void {
  writeJson(join(root, "package.json"), manifest);
}

function writeProvider(root: string, manifest: Record<string, unknown>): void {
  writeJson(join(root, "opencode-vibe-provider", "package.json"), manifest);
}

describe("mandate audit manifests", () => {
  it("accepts the root and allowlisted public provider manifests", async () => {
    const result = await runAudit(makeProject());

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("mandate audit clean");
  });

  it("rejects a wrong root package name", async () => {
    const root = makeProject();
    const manifest = rootManifest();
    manifest["name"] = "not-vibe-acp-client";
    writeRoot(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('package.json: name must be "vibe-acp-client"');
  });

  it("rejects a private root package", async () => {
    const root = makeProject();
    const manifest = rootManifest();
    manifest["private"] = true;
    writeRoot(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'package.json: must not set "private": true (package is published)',
    );
  });

  it("rejects a private provider package", async () => {
    const root = makeProject();
    const manifest = providerManifest();
    manifest["private"] = true;
    writeProvider(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'opencode-vibe-provider/package.json: must not set "private": true (package is published)',
    );
  });

  it("rejects a missing primary bin entry", async () => {
    const root = makeProject();
    const manifest = rootManifest();
    manifest["bin"] = { legacy: "dist/cli/main.js" };
    writeRoot(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("package.json: bin.vibe-acp-client must point into dist/");
    expect(result.stderr).toContain('package.json: unexpected bin entry "legacy"');
  });

  it("rejects an unapproved provider dependency", async () => {
    const root = makeProject();
    const manifest = providerManifest();
    manifest["dependencies"] = {
      ...(manifest["dependencies"] as Record<string, string>),
      "left-pad": "1.3.0",
    };
    writeProvider(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "opencode-vibe-provider/package.json: dependencies.left-pad is not on the dependency allowlist",
    );
  });

  it("rejects a provider engines.node floor below 22", async () => {
    const root = makeProject();
    const manifest = providerManifest();
    manifest["engines"] = { node: ">=20" };
    writeProvider(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'opencode-vibe-provider/package.json: engines.node must require >=22 (found ">=20")',
    );
  });

  it("rejects a file:.. facade spec on the published provider", async () => {
    const root = makeProject();
    const manifest = providerManifest();
    manifest["dependencies"] = {
      "@opencode/client": "2.5.1",
      "@opencode/plugin": "^2.0.0",
      "vibe-acp-client": "file:..",
    };
    writeProvider(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'opencode-vibe-provider/package.json: published provider must use a caret semver range for dependencies.vibe-acp-client (found "file:..")',
    );
  });

  it("rejects a non-local facade spec on the published provider", async () => {
    const root = makeProject();
    const manifest = providerManifest();
    manifest["dependencies"] = {
      "@opencode/client": "2.5.1",
      "@opencode/plugin": "^2.0.0",
      "vibe-acp-client": "link:..",
    };
    writeProvider(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'opencode-vibe-provider/package.json: published provider must use a caret semver range for dependencies.vibe-acp-client (found "link:..")',
    );
  });

  it("accepts a public provider with a caret semver facade dependency", async () => {
    const root = makeProject();
    const manifest = providerManifest();
    manifest["dependencies"] = {
      "@opencode/client": "2.5.1",
      "@opencode/plugin": "^2.0.0",
      "vibe-acp-client": "^0.3.0",
    };
    writeProvider(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("mandate audit clean");
  });

  it("rejects missing packaged LICENSE and NOTICE", async () => {
    const root = makeProject();
    const manifest = providerManifest();
    manifest["files"] = ["dist/"];
    writeProvider(root, manifest);

    const result = await runAudit(root);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'opencode-vibe-provider/package.json: "files" must include LICENSE',
    );
    expect(result.stderr).toContain(
      'opencode-vibe-provider/package.json: "files" must include NOTICE',
    );
  });
});
