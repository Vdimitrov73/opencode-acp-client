/**
 * Unit tests for the ACP path jail (src/acp/path-guard.ts, src/acp/fs.ts).
 *
 * Each test names the escape it blocks: `..` traversal, an absolute path on
 * the other side of the root, and a symlink that lives inside the root but
 * resolves outside. The Windows-style comparison tests run everywhere because
 * the normalizer is pure.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RequestError } from "@agentclientprotocol/sdk";
import {
  assertDirectoryInside,
  assertReadable,
  assertWritable,
  buildRootSet,
  createFsMethods,
  isPathInside,
  normalizePathForCompare,
  type RootSet,
} from "../../src/acp/index.js";

const TMP_ROOT = tmpdir();
const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(TMP_ROOT, "acp-guard-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(): Promise<{ project: string; rootSet: RootSet }> {
  const project = makeTempDir();
  mkdirSync(join(project, "src", "nested"), { recursive: true });
  writeFileSync(join(project, "src", "nested", "file.txt"), "inside\n");
  writeFileSync(join(project, "hello.txt"), "hello\n");
  return { project, rootSet: await buildRootSet({ cwd: project }) };
}

async function expectInvalidParams(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RequestError);
    return (error as RequestError).code;
  }
  throw new Error("expected the promise to reject");
}

describe("path guard containment", () => {
  it("allows a nested path inside the root", async () => {
    const { project, rootSet } = await setup();
    const resolved = await assertReadable(rootSet, join(project, "src", "nested", "file.txt"));
    expect(resolved).toBe(join(project, "src", "nested", "file.txt"));
  });

  it("resolves a root-relative path against the root", async () => {
    const { project, rootSet } = await setup();
    expect(await assertReadable(rootSet, "hello.txt")).toBe(join(project, "hello.txt"));
  });
});

describe("path guard escapes", () => {
  it("rejects .. traversal with -32602", async () => {
    const { project, rootSet } = await setup();
    const outside = join(project, "..", "escape.txt");
    expect(await expectInvalidParams(assertReadable(rootSet, outside))).toBe(-32602);
    expect(await expectInvalidParams(assertWritable(rootSet, "nested/../../escape.txt"))).toBe(
      -32602,
    );
  });

  it("rejects an absolute path outside the root with -32602", async () => {
    const { rootSet } = await setup();
    // /etc/passwd is readable but not inside the jail.
    expect(await expectInvalidParams(assertReadable(rootSet, "/etc/passwd"))).toBe(-32602);
    expect(await expectInvalidParams(assertWritable(rootSet, join(TMP_ROOT, "outside.txt")))).toBe(
      -32602,
    );
  });

  it("rejects a symlink inside the root that resolves outside with -32602", async () => {
    const { project, rootSet } = await setup();
    const outside = makeTempDir();
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "outside secret\n");
    const link = join(project, "link.txt");
    symlinkSync(secret, link);

    expect(await expectInvalidParams(assertReadable(rootSet, link))).toBe(-32602);
    // A symlinked directory is the same escape shape.
    symlinkSync(outside, join(project, "linked-dir"));
    expect(await expectInvalidParams(assertReadable(rootSet, join(project, "linked-dir", "secret.txt")))).toBe(
      -32602,
    );
  });

  it("allows a symlink inside the root that points inside", async () => {
    const { project, rootSet } = await setup();
    symlinkSync(join(project, "hello.txt"), join(project, "alias.txt"));
    expect(await assertReadable(rootSet, join(project, "alias.txt"))).toBe(join(project, "hello.txt"));
  });

  it("rejects a write whose parent directory does not exist", async () => {
    const { rootSet } = await setup();
    expect(await expectInvalidParams(assertWritable(rootSet, "missing-dir/out.txt"))).toBe(-32602);
  });

  it("rejects a NUL byte in the requested path", async () => {
    const { rootSet } = await setup();
    expect(await expectInvalidParams(assertReadable(rootSet, "hello\0.txt"))).toBe(-32602);
  });
});

describe("path guard directories", () => {
  it("refuses to serve a directory as a file", async () => {
    const { project, rootSet } = await setup();
    const fs = createFsMethods({ rootSet });
    await expect(
      fs.readTextFile({ sessionId: "s", path: join(project, "src") }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(await assertDirectoryInside(rootSet, join(project, "src"))).toBe(join(project, "src"));
  });
});

describe("path comparison normalization", () => {
  it("treats Windows separators and drive case as one path", () => {
    expect(isPathInside("C:\\Project", "C:\\Project\\src\\a.ts", false)).toBe(true);
    expect(isPathInside("C:\\Project", "c:\\project\\SRC\\a.ts", false)).toBe(true);
    expect(isPathInside("C:\\Project", "C:\\Project2\\a.ts", false)).toBe(false);
    expect(isPathInside("C:\\Project", "C:\\Project\\..\\Windows\\a.ts", false)).toBe(false);
    expect(normalizePathForCompare("C:\\Project\\src\\..\\a.ts", false)).toBe("c:/project/a.ts");
  });

  it("compares case-sensitively on posix-style roots", () => {
    expect(isPathInside("/tmp/app", "/tmp/app/src/a.ts", true)).toBe(true);
    expect(isPathInside("/tmp/app", "/TMP/app/a.ts", true)).toBe(false);
    expect(isPathInside("/", "/tmp/a", true)).toBe(true);
  });
});
