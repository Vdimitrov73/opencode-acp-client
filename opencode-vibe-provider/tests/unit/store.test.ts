/**
 * FileSessionStore concurrency (N3): the read/merge/write/rename sequence
 * runs under an exclusive lockfile, so two processes saving at once keep
 * both writers' rows. In-process tests pin the lock semantics (live-holder
 * timeout, stale steal, tombstones, leftovers); the two-process tests run
 * real `node` children against the built store and kill a lock holder
 * mid-loop to prove dead-holder recovery.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FileSessionStore, type SessionRow } from "../../src/store.js";

const PROVIDER_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST_STORE = join(PROVIDER_ROOT, "dist", "store.js");
const SRC_STORE = join(PROVIDER_ROOT, "src", "store.ts");

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-agent-store-test-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function row(sessionID: string): SessionRow {
  return {
    v: 1,
    sessionID,
    vibeSessionId: `vibe-${sessionID}`,
    cwd: "/tmp",
    modelId: "test-model",
    thinking: null,
    deliveredFingerprints: [],
    deliveredImages: [],
    messages: 0,
  };
}

function ids(rows: readonly SessionRow[]): string[] {
  return rows.map((entry) => entry.sessionID).sort();
}

function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  if (typeof child.pid !== "number") throw new Error("could not obtain a dead pid");
  return child.pid;
}

describe("FileSessionStore lock semantics (N3)", () => {
  it("round-trips rows, honors tombstones and leaves no tmp/lock files", () => {
    const path = join(tempDir(), "sessions.json");
    const store = new FileSessionStore(path);
    store.save([row("ses-a"), row("ses-b")]);
    expect(ids(store.load())).toEqual(["ses-a", "ses-b"]);

    // Tombstone wins over the on-disk copy, and a second store instance
    // (the other-process shape) merges instead of replacing.
    new FileSessionStore(path).save([row("ses-c")], ["ses-a"]);
    expect(ids(store.load())).toEqual(["ses-b", "ses-c"]);

    const leftovers = readdirSync(dirname(path)).filter(
      (name) => name.endsWith(".tmp") || name.endsWith(".lock"),
    );
    expect(leftovers).toEqual([]);
  });

  it("steals a stale lock left by a dead holder", () => {
    const path = join(tempDir(), "sessions.json");
    const lockPath = `${path}.lock`;
    writeFileSync(lockPath, `${deadPid()}\nstale-token\n`, "utf8");
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(lockPath, longAgo, longAgo);

    const store = new FileSessionStore(path, { lockWaitMs: 2_000 });
    store.save([row("ses-a")]);

    expect(ids(store.load())).toEqual(["ses-a"]);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("fails closed (and writes nothing) while a live holder owns the lock", () => {
    const path = join(tempDir(), "sessions.json");
    const store = new FileSessionStore(path, { lockWaitMs: 150, lockStaleMs: 60_000 });
    store.save([row("ses-keep")]);

    // Fresh lockfile naming this live process: never stealable in-window.
    writeFileSync(`${path}.lock`, `${process.pid}\nother-token\n`, "utf8");
    expect(() => store.save([row("ses-new")])).toThrow(/timed out/);
    expect(ids(new FileSessionStore(path).load())).toEqual(["ses-keep"]);

    rmSync(`${path}.lock`);
    store.save([row("ses-new")]);
    expect(ids(store.load())).toEqual(["ses-keep", "ses-new"]);
  });

  it("does not instantly steal an unparseable fresh lockfile", () => {
    const path = join(tempDir(), "sessions.json");
    writeFileSync(`${path}.lock`, "", "utf8");
    const store = new FileSessionStore(path, { lockWaitMs: 150 });
    expect(() => store.save([row("ses-a")])).toThrow(/timed out/);
  });
});

// --- genuine two-process tests ------------------------------------------------

const CHILD_SOURCE = `
import { FileSessionStore } from ${JSON.stringify("")};
const [storePath, prefix, iterations] = process.argv.slice(2);
const store = new FileSessionStore(storePath);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
for (let i = 0; i < Number(iterations); i += 1) {
  store.save([{
    v: 1,
    sessionID: prefix + "-" + i,
    vibeSessionId: "vibe-" + prefix + "-" + i,
    cwd: "/tmp",
    modelId: "test-model",
    thinking: null,
    // Fat rows (~20 KB each; 40 rows stay under the 1 MiB store cap) widen
    // the read/merge/write window so an unlocked save would interleave.
    deliveredFingerprints: Array.from({ length: 300 }, () => "f".repeat(64)),
    deliveredImages: [],
    messages: 0,
  }]);
  pause(2);
}
process.stdout.write("done\\n");
`;

function writeChildScript(dir: string): string {
  const script = join(dir, "writer.mjs");
  const source = CHILD_SOURCE.replace(
    '""',
    JSON.stringify(pathToFileURL(DIST_STORE).href),
  );
  writeFileSync(script, source, "utf8");
  return script;
}

function runChild(script: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`writer exited ${code}: ${stderr}`));
    });
  });
}

async function waitForSavedRows(
  path: string,
  needle: (count: number) => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (needle(new FileSessionStore(path).load().length)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for saved rows in ${path}`);
}

beforeAll(() => {
  // Two-process children import the built store (Node cannot load the TS
  // source on every supported runtime). `npm test` builds via pretest;
  // rebuild here only when the artifact is missing or stale.
  const stale =
    !existsSync(DIST_STORE) || statSync(DIST_STORE).mtimeMs < statSync(SRC_STORE).mtimeMs;
  if (stale) {
    const tscBin = join(PROVIDER_ROOT, "node_modules", "typescript", "bin", "tsc");
    const result = spawnSync(process.execPath, [tscBin, "-p", "tsconfig.json"], {
      cwd: PROVIDER_ROOT,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (result.status !== 0) {
      throw new Error(`building dist/store.js for the two-process tests failed:\n${result.stderr}`);
    }
  }
}, 180_000);

describe("FileSessionStore in real child processes (N3)", () => {
  it("simultaneous writers in two processes preserve both records", async () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "sessions.json");
    const script = writeChildScript(dir);

    await Promise.all([
      runChild(script, [path, "alpha", "20"]),
      runChild(script, [path, "beta", "20"]),
    ]);

    const loaded = ids(new FileSessionStore(path).load());
    for (let i = 0; i < 20; i += 1) {
      expect(loaded).toContain(`alpha-${i}`);
      expect(loaded).toContain(`beta-${i}`);
    }
    expect(loaded).toHaveLength(40);

    const leftovers = readdirSync(dir).filter(
      (name) => name.endsWith(".tmp") || name.endsWith(".lock"),
    );
    expect(leftovers).toEqual([]);
  }, 60_000);

  it("a writer after a killed lock holder steals the dead lock instead of hanging", async () => {
    const dir = tempDir();
    const path = join(dir, "sessions.json");
    const script = writeChildScript(dir);

//    const holder: ChildProcess = spawn(process.execPath, [script, path, "holder", "100000"], {
//      stdio: "ignore",
//    });
//    await waitForSavedRows(path, (count) => count >= 3, 15_000);

    const holder: ChildProcess = spawn(process.execPath, [script, path, "holder", "100000"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let holderStderr = "";
    holder.stderr?.setEncoding("utf8");
    holder.stderr?.on("data", (chunk: string) => {
      holderStderr += chunk;
    });
    try {
      await waitForSavedRows(path, (count) => count >= 3, 15_000);
    } catch (error) {
      holder.kill("SIGKILL");
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${reason}; holder exitCode=${String(holder.exitCode)}; holder stderr: ${holderStderr || "(none)"}`,
      );
    }
//    
    holder.kill("SIGKILL");
    await new Promise<void>((resolve) => holder.once("exit", () => resolve()));

    // The killed holder may have died mid-save, lockfile in place. The next
    // writer must recover promptly and keep what the holder persisted.
    await runChild(script, [path, "next", "5"]);

    const loaded = ids(new FileSessionStore(path).load());
    for (let i = 0; i < 5; i += 1) expect(loaded).toContain(`next-${i}`);
    expect(loaded.filter((id) => id.startsWith("holder-")).length).toBeGreaterThanOrEqual(3);
  }, 60_000);
});
