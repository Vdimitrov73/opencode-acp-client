import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runTraceCli } from "../../src/trace-cli.js";
import { formatTraceSummary, summarizeTraceText } from "../../src/trace-status.js";
import {
  TurnTrace,
  isTurnTraceRecord,
  parseTurnTraceLine,
  tracePathFromEnv,
  type TurnTraceRecord,
} from "../../src/turn-trace.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-trace-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function record(seq: number, reason: TurnTraceRecord["reason"] = "reused"): TurnTraceRecord {
  return {
    v: 1,
    seq,
    reason,
    outcome: "ok",
    durationBucket: "under_100ms",
  };
}

describe("turn trace schema and ring", () => {
  it("accepts only the fixed record shape and vocabulary", () => {
    expect(isTurnTraceRecord(record(1))).toBe(true);
    expect(isTurnTraceRecord({ ...record(1), extra: "secret" })).toBe(false);
    expect(isTurnTraceRecord({ ...record(1), reason: "prompt text" })).toBe(false);
    expect(isTurnTraceRecord({ ...record(1), outcome: "parked" })).toBe(false);
    expect(isTurnTraceRecord({ ...record(1), seq: -1 })).toBe(false);
    expect(parseTurnTraceLine("{\"torn\":")).toBeNull();
    expect(parseTurnTraceLine(JSON.stringify(record(2)))).toEqual(record(2));
  });

  it("keeps a bounded ring and reports only enum/counter fields", () => {
    const trace = new TurnTrace({ ringLimit: 3 });
    for (let seq = 1; seq <= 5; seq += 1) {
      trace.record({ reason: "reused", outcome: "ok", durationMs: seq * 200 });
    }
    const records = trace.list();
    expect(records.map((entry) => entry.seq)).toEqual([3, 4, 5]);
    expect(Object.keys(records[0] ?? {}).sort()).toEqual([
      "durationBucket",
      "outcome",
      "reason",
      "seq",
      "v",
    ]);
    expect(records.map((entry) => entry.durationBucket)).toEqual([
      "under_1s",
      "under_1s",
      "under_10s",
    ]);
  });

  it("writes JSONL and appends safely across interleaved writers", () => {
    const path = join(tempDir(), "trace.jsonl");
    const one = new TurnTrace({ path });
    const two = new TurnTrace({ path });
    for (let i = 0; i < 5; i += 1) {
      one.record({ reason: "created_initial", outcome: "ok", durationMs: 10 });
      two.record({ reason: "reused", outcome: "failed", durationMs: 2_000 });
    }
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(lines).toHaveLength(10);
    expect(lines.every((line) => parseTurnTraceLine(line) !== null)).toBe(true);
  });

  it("reads only the VIBE_ACP_DEBUG path and rejects empty/relative traces fail-open", async () => {
    expect(tracePathFromEnv({})).toBeUndefined();
    expect(tracePathFromEnv({ VIBE_ACP_DEBUG: "" })).toBeUndefined();
    expect(tracePathFromEnv({ VIBE_ACP_DEBUG: "/tmp/trace.jsonl" })).toBe(
      "/tmp/trace.jsonl",
    );
    expect(tracePathFromEnv({ VIBE_ACP_DEBUG: "relative.jsonl" })).toBe(
      "relative.jsonl",
    );
  });

  it("fails open with one warning for a relative or unwritable path", async () => {
    const relativeWarnings: string[] = [];
    const relative = new TurnTrace({
      path: "relative/trace.jsonl",
      onWarning: (message) => relativeWarnings.push(message),
    });
    relative.record({ reason: "reused", outcome: "ok", durationMs: 1 });
    relative.record({ reason: "reused", outcome: "ok", durationMs: 1 });
    expect(relativeWarnings).toHaveLength(1);
    expect(relative.list()).toHaveLength(2);

    const dir = tempDir();
    const blocker = join(dir, "not-a-dir");
    writeFileSync(blocker, "x", "utf8");
    const warnings: string[] = [];
    const unwritable = new TurnTrace({
      path: join(blocker, "trace.jsonl"),
      onWarning: (message) => warnings.push(message),
    });
    expect(() =>
      unwritable.record({ reason: "reused", outcome: "ok", durationMs: 1 }),
    ).not.toThrow();
    unwritable.record({ reason: "reused", outcome: "failed", durationMs: 1 });
    expect(warnings).toHaveLength(1);
    expect(unwritable.list()).toHaveLength(2);
    await unwritable.flush();
  });

  it("stops at the size cap without losing ring records", async () => {
    const path = join(tempDir(), "trace.jsonl");
    const warnings: string[] = [];
    const trace = new TurnTrace({
      path,
      maxBytes: 120,
      onWarning: (message) => warnings.push(message),
    });
    for (let i = 0; i < 5; i += 1) {
      trace.record({ reason: "reused", outcome: "ok", durationMs: 1 });
    }
    await trace.flush();
    const text = readFileSync(path, "utf8");
    expect(text.trim().split("\n").length).toBeLessThanOrEqual(2);
    expect(warnings).toHaveLength(1);
    expect(trace.list()).toHaveLength(5);
  });
});

describe("trace status summarizer and CLI", () => {
  it("skips torn, malformed and extra-field lines and counts fixed fields", () => {
    const good = [
      JSON.stringify(record(1, "created_initial")),
      JSON.stringify({ ...record(2), outcome: "aborted" }),
    ];
    const text = [
      good[0],
      "{\"v\":1,\"seq\":\"torn",
      JSON.stringify({ ...record(3), prompt: "secret prompt" }),
      "",
      good[1],
    ].join("\n");
    const summary = summarizeTraceText(text);
    expect(summary).toMatchObject({ total: 4, valid: 2, skipped: 2 });
    expect(summary.reasons.created_initial).toBe(1);
    expect(summary.reasons.reused).toBe(1);
    expect(summary.outcomes.ok).toBe(1);
    expect(summary.outcomes.aborted).toBe(1);
    expect(formatTraceSummary(summary)).toContain("created_initial: 1");
  });

  it("prints a fixture summary from a caller-supplied file only", () => {
    const path = join(tempDir(), "fixture.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify(record(1, "reused")),
        "not json",
        JSON.stringify(record(2, "rebuilt_load_failed")),
        "",
      ].join("\n"),
      "utf8",
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = runTraceCli([path], {
      stdout: (text) => stdout.push(text),
      stderr: (text) => stderr.push(text),
    });
    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    expect(stdout.join("")).toContain("turns: valid=2 skipped=1");
    expect(stdout.join("")).toContain("rebuilt_load_failed: 1");
  });

  it("reports usage errors without reading anything else", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    expect(
      runTraceCli([], {
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      }),
    ).toBe(2);
    expect(stderr.join("")).toContain("usage: vibe-provider-trace");
    expect(stdout).toEqual([]);
  });
});
