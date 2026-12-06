/**
 * Bounded per-invocation activity store (plan 20261125-vibe-live-activity,
 * architecture.md rev 2 section 6; research/security-testing.md section 1.7).
 *
 * The store lives in the long-running server plugin process: RPC is the only
 * transport and NOTHING is written to disk. Events are sanitized at append
 * (layer 2), seq is assigned here BEFORE any publisher sees the event (so
 * subscribe-then-snapshot loses nothing), and the per-invocation seq is the
 * only ordering the TUI needs to dedupe snapshot and live delivery.
 *
 * Locked bounds:
 * - ring: 200 events per invocation, oldest evicted first;
 * - retention: closed invocations kept 15 min, swept by an unref'd timer;
 *   active invocations never expire;
 * - count: 50 invocations, evicting oldest-completed-first; active invocations
 *   are never evicted by count;
 * - bytes: DEFAULT_MAX_TOTAL_BYTES = 32 MiB, oldest-completed-first, and when
 *   only active invocations remain the oldest events are trimmed (never the
 *   last one, so a terminal event can still be appended);
 * - closed: the terminal event closes the record and later appends are
 *   dropped, so late agent notifications cannot reopen an invocation.
 */

import type { ActivityEvent } from "opencode-acp-client/vibe";
import {
  sanitizeActivityEvent,
  type ActivityRedactor,
} from "./sanitize.js";
import { nodeTimers, type Timers } from "../timers.js";

export const DEFAULT_MAX_EVENTS = 200;
export const DEFAULT_RETENTION_MS = 15 * 60_000;
export const DEFAULT_MAX_INVOCATIONS = 50;
/** 32 MiB (research/security-testing.md section 1.7, locked by W2). */
export const DEFAULT_MAX_TOTAL_BYTES = 33_554_432;
export const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

export type InvocationStatus =
  | "running"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed"
  | "exited";

/**
 * Wire event: the sanitized activity event plus its store-assigned tags.
 *
 * The distributive mapped form (instead of an interface intersection) keeps
 * every field visible while giving the type an implicit index signature, so a
 * wire event is directly assignable to the host's `Record<string, unknown>`
 * emit payload without a cast.
 */
type WireTagged<T> = {
  readonly [K in keyof T]: T[K];
} & {
  readonly seq: number;
  readonly opencodeSessionID: string;
};

export type WireActivityEvent = ActivityEvent extends infer T
  ? T extends ActivityEvent
    ? WireTagged<T>
    : never
  : never;

export interface InvocationSummary {
  readonly invocationId: string;
  readonly opencodeSessionID: string;
  readonly status: InvocationStatus;
  readonly startedAt: number;
  readonly lastSeq: number;
  readonly closed: boolean;
}

export interface ActivitySnapshot {
  readonly invocation: InvocationSummary;
  readonly events: readonly WireActivityEvent[];
}

export interface BeginInvocationInput {
  readonly invocationId: string;
  readonly opencodeSessionID: string;
  readonly acpSessionId?: string | null;
  readonly status?: InvocationStatus;
}

export interface ActivityStoreOptions {
  readonly now?: () => number;
  readonly timers?: Timers;
  readonly maxEvents?: number;
  readonly retentionMs?: number;
  readonly maxInvocations?: number;
  readonly maxTotalBytes?: number;
  readonly sweepIntervalMs?: number;
  readonly redactor?: ActivityRedactor;
}

interface InvocationRecord {
  readonly invocationId: string;
  opencodeSessionID: string;
  acpSessionId: string | null;
  status: InvocationStatus;
  readonly startedAt: number;
  updatedAt: number;
  closed: boolean;
  closedAt: number | null;
  lastSeq: number;
  events: WireActivityEvent[];
  bytesApprox: number;
}

/** Terminal activity types and the status they close the record with. */
const TERMINAL_STATUS: Readonly<Record<string, InvocationStatus>> = {
  completed: "completed",
  cancelled: "cancelled",
  failed: "failed",
  process_exited: "exited",
};

export class ActivityStore {
  private readonly records = new Map<string, InvocationRecord>();
  private readonly clock: () => number;
  private readonly timers: Timers;
  private readonly maxEvents: number;
  private readonly retentionMs: number;
  private readonly maxInvocations: number;
  private readonly maxTotalBytes: number;
  private readonly sweepIntervalMs: number;
  private readonly redactor: ActivityRedactor | undefined;
  private totalBytes = 0;
  private sweepTimer: unknown = null;
  private disposed = false;

  constructor(options: ActivityStoreOptions = {}) {
    this.clock = options.now ?? (() => Date.now());
    this.timers = options.timers ?? nodeTimers;
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxInvocations = options.maxInvocations ?? DEFAULT_MAX_INVOCATIONS;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.redactor = options.redactor;
  }

  /** Total accounted payload bytes across every retained invocation. */
  get totalBytesApprox(): number {
    return this.totalBytes;
  }

  /** Number of retained invocations (active plus not-yet-expired closed). */
  get size(): number {
    return this.records.size;
  }

  has(invocationId: string): boolean {
    return this.records.has(invocationId);
  }

  /**
   * Creates (or refreshes) the record for one tool invocation. The invocation
   * id is minted by the facade; the opencodeSessionID is the host session the
   * tool call belongs to. Idempotent: a repeated begin keeps the first
   * creation time and only refreshes status/acpSessionId.
   */
  begin(input: BeginInvocationInput): InvocationSummary {
    const existing = this.records.get(input.invocationId);
    if (existing !== undefined) {
      if (input.opencodeSessionID.length > 0) {
        existing.opencodeSessionID = input.opencodeSessionID;
      }
      if (input.acpSessionId !== undefined) {
        existing.acpSessionId = input.acpSessionId;
      }
      if (input.status !== undefined && !existing.closed) {
        existing.status = input.status;
      }
      existing.updatedAt = this.clock();
      return summarize(existing);
    }
    const now = this.clock();
    const record: InvocationRecord = {
      invocationId: input.invocationId,
      opencodeSessionID: input.opencodeSessionID,
      acpSessionId: input.acpSessionId ?? null,
      status: input.status ?? "running",
      startedAt: now,
      updatedAt: now,
      closed: false,
      closedAt: null,
      lastSeq: 0,
      events: [],
      bytesApprox: 0,
    };
    this.records.set(record.invocationId, record);
    this.armSweeper();
    this.evictByCount();
    return summarize(record);
  }

  /**
   * Appends one activity event and returns its wire form (sanitized, tagged,
   * seq assigned) for the publisher. Returns null when the invocation is
   * unknown or already closed: a late notification is dropped, never stored.
   */
  append(invocationId: string, event: ActivityEvent): WireActivityEvent | null {
    const record = this.records.get(invocationId);
    if (record === undefined || record.closed) return null;

    const clean = sanitizeActivityEvent(
      event,
      this.redactor === undefined ? {} : { redactor: this.redactor },
    );
    const seq = record.lastSeq + 1;
    const wire = taggedWire(clean, record, seq);
    record.lastSeq = seq;
    record.updatedAt = this.clock();
    if (wire.type === "session_created" && wire.sessionId !== undefined) {
      record.acpSessionId = wire.sessionId;
    }

    const bytes = measure(wire);
    record.events.push(wire);
    record.bytesApprox += bytes;
    this.totalBytes += bytes;
    this.trimRing(record);

    const terminal = TERMINAL_STATUS[wire.type];
    if (terminal !== undefined) {
      record.status = terminal;
      record.closed = true;
      record.closedAt = record.updatedAt;
    }

    this.evictByCount();
    this.evictByBytes();
    return wire;
  }

  /** Updates the live status (`running` -> `cancelling`) of an open record. */
  setStatus(invocationId: string, status: InvocationStatus): boolean {
    const record = this.records.get(invocationId);
    if (record === undefined || record.closed) return false;
    record.status = status;
    record.updatedAt = this.clock();
    return true;
  }

  /** Explicitly closes a record (cleanup path without a terminal event). */
  close(invocationId: string, status: InvocationStatus = "completed"): boolean {
    const record = this.records.get(invocationId);
    if (record === undefined || record.closed) return false;
    record.status = status;
    record.closed = true;
    record.closedAt = this.clock();
    record.updatedAt = record.closedAt;
    return true;
  }

  snapshot(invocationId: string): ActivitySnapshot | null {
    const record = this.records.get(invocationId);
    if (record === undefined) return null;
    return {
      invocation: summarize(record),
      events: [...record.events],
    };
  }

  eventsAfter(invocationId: string, afterSeq: number): readonly WireActivityEvent[] {
    const record = this.records.get(invocationId);
    if (record === undefined) return [];
    return record.events.filter((event) => event.seq > afterSeq);
  }

  /** Insertion order (oldest first); closed records remain until swept. */
  listInvocations(): readonly InvocationSummary[] {
    return [...this.records.values()].map(summarize);
  }

  /**
   * Cheap poll for the TUI: the same summaries, most recently updated first,
   * so a reconnecting client can pick the newest invocation without snapshots.
   */
  latestState(): readonly InvocationSummary[] {
    return [...this.listInvocations()].sort(
      (left, right) => right.lastSeq - left.lastSeq,
    );
  }

  /** Stops the retention sweeper and releases every retained payload. */
  dispose(): void {
    this.disposed = true;
    if (this.sweepTimer !== null) {
      this.timers.clear(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.records.clear();
    this.totalBytes = 0;
  }

  private trimRing(record: InvocationRecord): void {
    while (record.events.length > this.maxEvents) {
      const removed = record.events.shift();
      if (removed === undefined) return;
      this.subtractBytes(record, removed);
    }
  }

  private evictByCount(): void {
    while (this.records.size > this.maxInvocations) {
      const victim = this.oldestClosed();
      if (victim === undefined) return;
      this.deleteRecord(victim);
    }
  }

  private evictByBytes(): void {
    while (this.totalBytes > this.maxTotalBytes) {
      const closed = this.oldestClosed();
      if (closed !== undefined) {
        this.deleteRecord(closed);
        continue;
      }
      const active = this.largestActive();
      // Keep the newest event: the terminal event still has to fit.
      if (active === undefined || active.events.length <= 1) return;
      const removed = active.events.shift();
      if (removed === undefined) return;
      this.subtractBytes(active, removed);
    }
  }

  private oldestClosed(): InvocationRecord | undefined {
    let oldest: InvocationRecord | undefined;
    for (const record of this.records.values()) {
      if (!record.closed) continue;
      if (oldest === undefined || closedOrder(record) < closedOrder(oldest)) {
        oldest = record;
      }
    }
    return oldest;
  }

  private largestActive(): InvocationRecord | undefined {
    let largest: InvocationRecord | undefined;
    for (const record of this.records.values()) {
      if (record.closed) continue;
      if (largest === undefined || record.bytesApprox > largest.bytesApprox) {
        largest = record;
      }
    }
    return largest;
  }

  private deleteRecord(record: InvocationRecord): void {
    this.records.delete(record.invocationId);
    this.totalBytes -= record.bytesApprox;
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  private subtractBytes(record: InvocationRecord, event: WireActivityEvent): void {
    const bytes = measure(event);
    record.bytesApprox -= bytes;
    this.totalBytes -= bytes;
    if (record.bytesApprox < 0) record.bytesApprox = 0;
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  private armSweeper(): void {
    if (this.disposed || this.sweepTimer !== null) return;
    this.sweepTimer = this.timers.set(() => {
      this.sweepTimer = null;
      this.sweepExpired();
      if (this.records.size > 0) this.armSweeper();
    }, this.sweepIntervalMs);
  }

  private sweepExpired(): void {
    const cutoff = this.clock() - this.retentionMs;
    for (const record of [...this.records.values()]) {
      if (!record.closed) continue;
      if (record.closedAt === null || record.closedAt <= cutoff) {
        this.deleteRecord(record);
      }
    }
  }
}

function closedOrder(record: InvocationRecord): number {
  return record.closedAt ?? record.startedAt;
}

function summarize(record: InvocationRecord): InvocationSummary {
  return {
    invocationId: record.invocationId,
    opencodeSessionID: record.opencodeSessionID,
    status: record.status,
    startedAt: record.startedAt,
    lastSeq: record.lastSeq,
    closed: record.closed,
  };
}

/**
 * Every declared activity field (the wire schema minus the store tags). The
 * wire event is built by copying exactly these keys off the sanitized event, in
 * its own key order, so an undeclared property can never reach the broadcast -
 * not even one a future sanitize change let through - and the layer-1 trust
 * marker (a symbol, invisible to `Object.entries`) can never be copied.
 */
const DECLARED_WIRE_FIELDS: ReadonlySet<string> = new Set([
  "invocationId",
  "at",
  "sessionId",
  "type",
  "pid",
  "protocolVersion",
  "agentName",
  "agentVersion",
  "cwd",
  "stopReason",
  "message",
  "code",
  "signal",
  "intentional",
  "delta",
  "text",
  "active",
  "entries",
  "toolCallId",
  "title",
  "kind",
  "status",
  "path",
  "diff",
  "requestId",
  "contextUsed",
  "contextSize",
  "cost",
  "attempt",
]);

/** The sanitized event plus the store's tags, declared fields only. */
function taggedWire(
  clean: ActivityEvent,
  record: InvocationRecord,
  seq: number,
): WireActivityEvent {
  const wire: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(clean)) {
    if (DECLARED_WIRE_FIELDS.has(key)) wire[key] = value;
  }
  // The record's own tags are authoritative, so an event cannot spoof another
  // invocation or session on the broadcast bus.
  wire["invocationId"] = record.invocationId;
  wire["opencodeSessionID"] = record.opencodeSessionID;
  wire["seq"] = seq;
  return wire as unknown as WireActivityEvent;
}

/**
 * Byte accounting for the memory budget. PNG-free, portable and stable: the
 * serialized wire payload is exactly what a client receives, and every string
 * is already capped by layer 2, so one event cannot blow the budget by itself.
 */
function measure(event: WireActivityEvent): number {
  return Buffer.byteLength(JSON.stringify(event), "utf8");
}
