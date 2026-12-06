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
 *   last one, so a terminal event can still be appended); accounting is an
 *   O(fields) upper-bound estimate per event and only serializes what it
 *   retains once the total reaches a quarter of the budget
 *   (`estimateWireBytes`, `settleAccountingMode`);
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
  /**
   * Accounted bytes per event, index-aligned with `events`. Kept per event so
   * an eviction subtracts the number the event was accounted with instead of
   * measuring it again.
   */
  bytes: number[];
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
  /**
   * Budget pressure threshold: a quarter of the budget. Below it every event is
   * accounted by estimate, at or above it the store serializes to measure.
   */
  private readonly exactThreshold: number;
  private totalBytes = 0;
  private exactAccounting = false;
  private exactMeasurements = 0;
  private sweepTimer: unknown = null;
  private disposed = false;

  constructor(options: ActivityStoreOptions = {}) {
    this.clock = options.now ?? (() => Date.now());
    this.timers = options.timers ?? nodeTimers;
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.retentionMs = options.retentionMs ?? DEFAULT_RETENTION_MS;
    this.maxInvocations = options.maxInvocations ?? DEFAULT_MAX_INVOCATIONS;
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.exactThreshold = this.maxTotalBytes / 4;
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    this.redactor = options.redactor;
  }

  /** Total accounted payload bytes across every retained invocation. */
  get totalBytesApprox(): number {
    return this.totalBytes;
  }

  /**
   * Diagnostics: how many events were measured by serializing them. Stays 0
   * while the accounted total is below a quarter of the budget, which is the
   * contract of the append hot path (tests pin it).
   */
  get exactMeasurementCount(): number {
    return this.exactMeasurements;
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
      bytes: [],
      bytesApprox: 0,
    };
    this.records.set(record.invocationId, record);
    this.armSweeper();
    this.evictByCount();
    this.settleAccountingMode();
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

    const bytes = this.exactAccounting
      ? this.measureExact(wire)
      : estimateWireBytes(wire);
    record.events.push(wire);
    record.bytes.push(bytes);
    record.bytesApprox += bytes;
    this.totalBytes += bytes;
    this.settleAccountingMode();
    this.trimRing(record);

    const terminal = TERMINAL_STATUS[wire.type];
    if (terminal !== undefined) {
      record.status = terminal;
      record.closed = true;
      record.closedAt = record.updatedAt;
    }

    this.evictByCount();
    this.evictByBytes();
    this.settleAccountingMode();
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
      if (!this.dropOldest(record)) return;
    }
  }

  /**
   * Drops the oldest event of one record together with its accounted bytes, so
   * the ring and the accounting can never disagree (and no event is measured
   * twice).
   */
  private dropOldest(record: InvocationRecord): boolean {
    const removed = record.events.shift();
    if (removed === undefined) return false;
    const bytes = record.bytes.shift() ?? 0;
    record.bytesApprox = Math.max(0, record.bytesApprox - bytes);
    this.totalBytes = Math.max(0, this.totalBytes - bytes);
    return true;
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
      if (!this.dropOldest(active)) return;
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

  /**
   * Switches between estimate and exact byte accounting.
   *
   * Below a quarter of the budget (`exactThreshold`) an event is accounted by
   * `estimateWireBytes`, so appending and evicting never serialize. From there
   * on the store re-measures what it retains with `JSON.stringify` and keeps
   * doing so, so the budget is enforced on real serialized bytes even if the
   * estimate were ever to drift; once evictions bring the total back under half
   * of that threshold the estimate takes over again (the band stops a flapping
   * switch).
   *
   * Both numbers are valid bounds for their own event - the estimate is an upper
   * bound of the serialized size (tests pin the corpus) - so a switch can never
   * make the accounting under-count the retained payload.
   */
  private settleAccountingMode(): void {
    if (this.exactAccounting) {
      if (this.totalBytes >= this.exactThreshold / 2) return;
      this.exactAccounting = false;
    } else if (this.totalBytes >= this.exactThreshold) {
      this.exactAccounting = true;
    } else {
      return;
    }
    let total = 0;
    for (const record of this.records.values()) {
      let recordTotal = 0;
      for (let index = 0; index < record.events.length; index += 1) {
        const event = record.events[index];
        let bytes = 0;
        if (event !== undefined) {
          bytes = this.exactAccounting
            ? this.measureExact(event)
            : estimateWireBytes(event);
        }
        record.bytes[index] = bytes;
        recordTotal += bytes;
      }
      record.bytesApprox = recordTotal;
      total += recordTotal;
    }
    this.totalBytes = total;
  }

  private measureExact(event: WireActivityEvent): number {
    this.exactMeasurements += 1;
    return exactBytes(event);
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
    this.settleAccountingMode();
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
 * Serialized-byte accounting for the memory budget.
 *
 * `JSON.stringify` of the wire event is exactly what a client receives, but
 * building that string on every append - and again for every evicted event -
 * costs a full serialization per event on the ACP read path.
 * `estimateWireBytes` walks the same fields and returns an UPPER BOUND of the
 * serialized size with no allocation and no per-character JavaScript loop:
 * keys, quotes, separators, numbers, booleans and null are exact, a string of
 * printable ASCII without a quote or a backslash is exact, and every other
 * string is bounded by 3 bytes per UTF-16 unit (6 when it holds a unit that
 * JSON escapes as \uXXXX: a C0 control other than \b \t \n \f \r, or an
 * unpaired surrogate half). Both string tests return at the first offending
 * unit, so escaped content costs almost nothing and clean text costs one native
 * scan.
 *
 * An upper bound, never smaller than the serialized size, is what the budget
 * needs: an undercount would evict late and let the retained payload grow past
 * `maxTotalBytes` in bytes actually held. The price is conservatism for strings
 * with escapes or wide characters (up to 3x, or 6x with unpaired surrogate
 * halves), so the store switches to `exactBytes` once the accounted total
 * reaches a quarter of the budget (see `settleAccountingMode`).
 */
export function estimateWireBytes(event: WireActivityEvent): number {
  return estimateValueBytes(event);
}

/** Serialized size bound of one JSON value, without serializing it. */
function estimateValueBytes(value: unknown): number {
  if (typeof value === "string") return estimateStringBytes(value);
  // JSON writes a finite number with Number::toString and a non-finite one as
  // the literal null.
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value).length : 4;
  }
  if (typeof value === "boolean") return value ? 4 : 5;
  if (value === null) return 4;
  if (Array.isArray(value)) {
    let bytes = 2;
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) bytes += 1;
      const item: unknown = value[index];
      // An array slot JSON cannot represent is serialized as null.
      bytes += item === undefined ? 4 : estimateValueBytes(item);
    }
    return bytes;
  }
  if (typeof value === "object") {
    let bytes = 2;
    let members = 0;
    // for-in over a wire event: no array, no pair per field (Object.entries
    // allocates both, which costs more than the whole estimate for a small
    // event). Own properties only in practice: the wire event is a literal.
    for (const key in value) {
      const member = (value as Record<string, unknown>)[key];
      // JSON drops these members entirely, so they cost no bytes.
      if (
        member === undefined ||
        typeof member === "function" ||
        typeof member === "symbol"
      ) {
        continue;
      }
      if (members > 0) bytes += 1;
      bytes += estimateStringBytes(key) + 1 + estimateValueBytes(member);
      members += 1;
    }
    return bytes;
  }
  // undefined, functions and symbols serialize to nothing.
  return 0;
}

/**
 * Printable ASCII that JSON writes unchanged: 0x20-0x7E without the quote
 * (0x22) and the backslash (0x5C). Such a string costs its length plus quotes.
 */
const NOT_PLAIN_ASCII = /[^\x20\x21\x23-\x5B\x5D-\x7E]/;

/**
 * Units `JSON.stringify` escapes as a six-byte \uXXXX: C0 controls other than
 * \b, \t, \n, \f and \r (those are two-character escapes) and any unpaired
 * surrogate half. A paired half is four bytes for two units, so it stays inside
 * the three-bytes-per-unit bound; an unpaired one does not.
 */
const WIDE_ESCAPE = /[\u0000-\u0007\u000B\u000E-\u001F\uD800-\uDFFF]/;

/**
 * Serialized size bound of one JSON string value, quotes included.
 *
 * Exact for printable ASCII. Otherwise at most 3 bytes per UTF-16 unit, which
 * covers a two-character escape (2), two-byte UTF-8 (2), three-byte UTF-8 (3)
 * and an astral pair (4 for two units); 6 per unit when `WIDE_ESCAPE` can fire.
 * Both tests stop at the first offending unit, so the common escaped payload
 * (text with newlines, code with quotes) costs a few units of work, and only
 * clean text pays for a full scan.
 */
function estimateStringBytes(value: string): number {
  if (!NOT_PLAIN_ASCII.test(value)) return 2 + value.length;
  return 2 + (WIDE_ESCAPE.test(value) ? 6 : 3) * value.length;
}

/** The exact serialized size: the near-budget path, and only that. */
function exactBytes(event: WireActivityEvent): number {
  return Buffer.byteLength(JSON.stringify(event), "utf8");
}
