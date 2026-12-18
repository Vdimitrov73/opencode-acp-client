/**
 * Per-turn reuse/rebuild diagnostics for the provider's persistent sessions.
 *
 * The trace is deliberately narrow: a fixed reason/outcome vocabulary, a
 * fixed duration bucket, a bounded in-memory ring for RPC, and an optional
 * append-only JSONL file named by VIBE_ACP_DEBUG (absolute path only).
 * Records contain no prompt text, paths, session ids, model/config values,
 * error text or environment values. File I/O is fail-open: a bad path or a
 * write failure disables the file after one warning and never affects a turn.
 */

import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";

export const TURN_REASONS = [
  "reused",
  "adopted_prewarm",
  "created_initial",
  "resumed_loaded",
  "rebuilt_transcript_diverged",
  "rebuilt_history_unplaced",
  "rebuilt_load_failed",
  "rebuilt_fork_fallback",
  "continued_parked",
  "refused_unproven",
  "refused_stale",
] as const;

export type TurnReason = (typeof TURN_REASONS)[number];

export const TURN_OUTCOMES = ["ok", "failed", "aborted", "refused"] as const;

export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

export const TURN_DURATION_BUCKETS = [
  "under_100ms",
  "under_1s",
  "under_10s",
  "over_10s",
] as const;

export type TurnDurationBucket = (typeof TURN_DURATION_BUCKETS)[number];

export const TURN_TRACE_VERSION = 1;
export const TURN_RING_LIMIT = 50;
export const DEFAULT_TRACE_MAX_BYTES = 1024 * 1024;
export const DEBUG_TRACE_ENV = "VIBE_ACP_DEBUG";

export interface TurnTraceRecord {
  readonly v: typeof TURN_TRACE_VERSION;
  readonly seq: number;
  readonly reason: TurnReason;
  readonly outcome: TurnOutcome;
  readonly durationBucket: TurnDurationBucket;
}

export interface TurnTraceInput {
  readonly reason: TurnReason;
  readonly outcome: TurnOutcome;
  readonly durationMs: number;
}

export interface TurnTraceSink {
  record(input: TurnTraceInput): void;
}

export interface TurnTraceOptions {
  readonly path?: string;
  readonly ringLimit?: number;
  readonly maxBytes?: number;
  readonly onWarning?: (message: string) => void;
  readonly onRecord?: (record: TurnTraceRecord) => void;
}

const MAX_SEQ = 1_000_000_000;

export function durationBucket(durationMs: number): TurnDurationBucket {
  if (!Number.isFinite(durationMs) || durationMs < 100) return "under_100ms";
  if (durationMs < 1_000) return "under_1s";
  if (durationMs < 10_000) return "under_10s";
  return "over_10s";
}

export function tracePathFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const raw = env[DEBUG_TRACE_ENV];
  return raw === undefined || raw.length === 0 ? undefined : raw;
}

export function isTurnTraceRecord(value: unknown): value is TurnTraceRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 5) return false;
  for (const key of ["v", "seq", "reason", "outcome", "durationBucket"]) {
    if (!(key in record)) return false;
  }
  if (record["v"] !== TURN_TRACE_VERSION) return false;
  const seq = record["seq"];
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || seq > MAX_SEQ) {
    return false;
  }
  return (
    typeof record["reason"] === "string" &&
    (TURN_REASONS as readonly string[]).includes(record["reason"]) &&
    typeof record["outcome"] === "string" &&
    (TURN_OUTCOMES as readonly string[]).includes(record["outcome"]) &&
    typeof record["durationBucket"] === "string" &&
    (TURN_DURATION_BUCKETS as readonly string[]).includes(record["durationBucket"])
  );
}

export function parseTurnTraceLine(line: string): TurnTraceRecord | null {
  if (line.trim().length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  return isTurnTraceRecord(value) ? value : null;
}

export class TurnTrace implements TurnTraceSink {
  private readonly ring: TurnTraceRecord[] = [];
  private readonly ringLimit: number;
  private readonly maxBytes: number;
  private readonly path: string | undefined;
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly onRecord: ((record: TurnTraceRecord) => void) | undefined;
  private seq = 0;
  private fd: number | null = null;
  private fileDisabled = false;
  private warned = false;

  constructor(options: TurnTraceOptions = {}) {
    this.ringLimit = Math.max(1, Math.floor(options.ringLimit ?? TURN_RING_LIMIT));
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_TRACE_MAX_BYTES));
    this.onWarning = options.onWarning;
    this.onRecord = options.onRecord;
    const raw = options.path;
    if (raw !== undefined && raw.length > 0 && !isAbsolute(raw)) {
      this.path = undefined;
      this.fileDisabled = true;
      this.warn("trace: VIBE_ACP_DEBUG must be an absolute path; file trace disabled");
    } else {
      this.path = raw !== undefined && raw.length > 0 ? raw : undefined;
    }
  }

  record(input: TurnTraceInput): TurnTraceRecord {
    this.seq = this.seq >= MAX_SEQ ? 1 : this.seq + 1;
    const record: TurnTraceRecord = {
      v: TURN_TRACE_VERSION,
      seq: this.seq,
      reason: input.reason,
      outcome: input.outcome,
      durationBucket: durationBucket(input.durationMs),
    };
    this.ring.push(record);
    if (this.ring.length > this.ringLimit) this.ring.shift();
    try {
      this.onRecord?.(record);
    } catch {
      // An optional observer costs the event, never the turn.
    }
    this.write(record);
    return record;
  }

  list(): readonly TurnTraceRecord[] {
    return [...this.ring];
  }

  async flush(): Promise<void> {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    try {
      closeSync(fd);
    } catch {
      // Best effort: the OS closes on exit anyway.
    }
  }

  private write(record: TurnTraceRecord): void {
    if (this.path === undefined || this.fileDisabled) return;
    try {
      if (this.fd === null) {
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        this.fd = openSync(this.path, "a", 0o600);
      }
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      if (fstatSync(this.fd).size + bytes > this.maxBytes) {
        this.disable("trace: file trace disabled at its size cap");
        return;
      }
      writeSync(this.fd, line, null, "utf8");
    } catch {
      this.disable("trace: file trace disabled after an I/O failure");
    }
  }

  private disable(message: string): void {
    this.fileDisabled = true;
    const fd = this.fd;
    this.fd = null;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best effort.
      }
    }
    this.warn(message);
  }

  private warn(message: string): void {
    if (this.warned) return;
    this.warned = true;
    try {
      this.onWarning?.(message);
    } catch {
      // A warning surface failure cannot fail a turn.
    }
  }
}

export function createTurnTrace(options: TurnTraceOptions = {}): TurnTrace {
  return new TurnTrace(options);
}
