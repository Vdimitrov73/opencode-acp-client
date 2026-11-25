import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSessionCwd, type SessionLocationSource } from "../../src/cwd.js";

const TMP_ROOT = "/tmp/opencode";
const created: string[] = [];

function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, `${prefix}-`));
  created.push(dir);
  return dir;
}

function sourceFor(directory: string): SessionLocationSource {
  return {
    session: {
      get: async () => ({ location: { directory } }),
    },
  };
}

const context = { sessionID: "ses_test" } as const;

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveSessionCwd (lock 5)", () => {
  it("returns the realpath of the session directory and ignores the plugin location", async () => {
    const project = makeRoot("cwd-ok");
    const resolved = await resolveSessionCwd(sourceFor(project), context);
    expect(resolved).toBe(realpathSync(project));
  });

  it("accepts an existing subdirectory and returns its realpath", async () => {
    const project = makeRoot("cwd-sub");
    mkdirSync(join(project, "packages", "api"), { recursive: true });
    await expect(resolveSessionCwd(sourceFor(project), context, "packages/api")).resolves.toBe(
      realpathSync(join(project, "packages", "api")),
    );
  });

  it("rejects a relative escape and an absolute path outside the workspace", async () => {
    const project = makeRoot("cwd-escape");
    const outside = makeRoot("cwd-outside");
    await expect(resolveSessionCwd(sourceFor(project), context, "../cwd-outside")).rejects.toThrow(
      /outside the session workspace/,
    );
    await expect(resolveSessionCwd(sourceFor(project), context, outside)).rejects.toThrow(
      /outside the session workspace/,
    );
  });

  it("rejects a symlink inside the workspace that resolves outside it", async () => {
    const project = makeRoot("cwd-link");
    const outside = makeRoot("cwd-link-target");
    symlinkSync(outside, join(project, "linked"));
    await expect(resolveSessionCwd(sourceFor(project), context, "linked")).rejects.toThrow(
      /resolves outside the session workspace/,
    );
  });

  it("rejects a missing, non-directory or relative session directory", async () => {
    const project = makeRoot("cwd-invalid");
    const missing = join(project, "missing");
    expect(() => mkdirSync(missing)).not.toThrow();
    rmSync(missing, { recursive: true, force: true });
    await expect(resolveSessionCwd(sourceFor(missing), context)).rejects.toThrow(/does not exist/);

    const file = join(project, "file.txt");
    writeFileSync(file, "not a dir");
    await expect(resolveSessionCwd(sourceFor(file), context)).rejects.toThrow(/not a directory/);

    await expect(resolveSessionCwd(sourceFor("relative/dir"), context)).rejects.toThrow(/must be absolute/);
  });

  it("rejects an empty or NUL input cwd before touching the filesystem", async () => {
    const project = makeRoot("cwd-nul");
    await expect(resolveSessionCwd(sourceFor(project), context, "")).rejects.toThrow(/empty or contains a NUL/);
    await expect(resolveSessionCwd(sourceFor(project), context, "a\0b")).rejects.toThrow(/empty or contains a NUL/);
  });

  it("fails closed when the session lookup throws (no plugin-location fallback)", async () => {
    const ctx: SessionLocationSource = {
      session: {
        get: async () => {
          throw new Error("session not found");
        },
      },
    };
    await expect(resolveSessionCwd(ctx, context)).rejects.toThrow(/cannot read the session location/);
  });
});
