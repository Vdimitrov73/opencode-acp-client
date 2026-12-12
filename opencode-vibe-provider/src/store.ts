/**
 * Durable session-row store (Phase 2, R11).
 *
 * Rows are ids, counts, hashes, references and metadata only - never
 * message text. Persistence is a single bounded JSON file in OpenCode's
 * config directory, written atomically (tmp + rename); a torn or
 * oversized file reads as empty rather than failing activation, which
 * costs one re-seed - the pre-R11 behaviour. The host `ctx.storage`
 * Effect API exists, but its promise-context shape is unverified from
 * this plugin's ctx; the config-dir file matches the catalogue-cache
 * precedent and is testable without a live host. Recorded as a bounded
 * deviation in docs/implementation-roadmap.md (R11 notes).
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageRef } from "./attachments.js";
import type { Spend } from "./cost.js";
import type { Counts } from "./usage.js";
import type { WorkspaceTrust } from "opencode-acp-client/vibe";

export const SESSION_STORE_VERSION = 1;
export const MAX_SESSION_ROWS = 50;
const MAX_STORE_BYTES = 1024 * 1024;

export interface InflightRecord {
  /** Per-message prompt fingerprints after this delivery (full new lineage). */
  readonly deliveredFingerprints: readonly string[];
  /** Image references this delivery carried, flattened in prompt order. */
  readonly imageRefs: readonly ImageRef[];
  /** Journal entries accepted before this delivery. */
  readonly messagesBefore: number;
  /** Text of the last delivered message (replay tail match). */
  readonly lastText: string;
  /** True when the delivery was a whole-conversation seed. */
  readonly seed: boolean;
}

export interface SessionRow {
  readonly v: number;
  readonly sessionID: string;
  readonly vibeSessionId: string;
  readonly cwd: string;
  readonly workspaceTrust?: WorkspaceTrust;
  readonly modelId: string;
  readonly thinking: string | null;
  /** Canonical prompt fingerprints in delivery order (text + images). */
  readonly deliveredFingerprints: readonly string[];
  /** Image references per delivered message, parallel to the fingerprints. */
  readonly deliveredImages: readonly (readonly ImageRef[])[];
  readonly messages: number;
  readonly baseline?: Counts;
  readonly spend?: Spend;
  readonly title?: string;
  readonly claimedTitle?: string;
  readonly inflight?: InflightRecord;
  readonly stale?: boolean;
  /** Per-journal-entry mapping (Phase 3, R16): id from load replays, covers count. */
  readonly journal?: readonly { readonly id?: string; readonly covers: number }[];
  /** Assistant message ids from other providers already delivered (catch-up). */
  readonly foreign?: readonly string[];
  /** Background notification ids awaiting delivery (wakes, R15). */
  readonly pendingWakes?: readonly string[];
  /** Wake ids already delivered; a repeat is refused, never replayed. */
  readonly committedWakes?: readonly string[];
  /** Fork cut (delivered-message count) to apply at the next open (R16). */
  readonly pendingForkCut?: number;
  /** Revert cut (delivered-message count) to apply at the next turn (R16). */
  readonly pendingRevertCut?: number;
}

export interface SessionStore {
  load(): SessionRow[] | Promise<SessionRow[]>;
  /**
   * Persists rows. `deletedSessionIDs` names rows this process removed
   * since its last save: implementations merge against the current
   * stored set (F3) so another process's rows survive this save, while
   * tombstoned ids do not resurrect.
   */
  save(
    rows: readonly SessionRow[],
    deletedSessionIDs?: readonly string[],
  ): void | Promise<void>;
}

/** Merge rule shared by both stores: incoming wins per id, tombstones drop. */
function mergeRows(
  current: readonly SessionRow[],
  incoming: readonly SessionRow[],
  deleted: ReadonlySet<string>,
): SessionRow[] {
  const byId = new Map<string, SessionRow>();
  for (const row of current) {
    if (!deleted.has(row.sessionID)) byId.set(row.sessionID, row);
  }
  for (const row of incoming) byId.set(row.sessionID, row);
  return [...byId.values()].slice(0, MAX_SESSION_ROWS);
}

/** Volatile store for tests and store-less registries. */
export class MemorySessionStore implements SessionStore {
  private rows: SessionRow[] = [];

  load(): SessionRow[] {
    return [...this.rows];
  }

  save(rows: readonly SessionRow[], deletedSessionIDs: readonly string[] = []): void {
    this.rows = mergeRows(this.rows, rows, new Set(deletedSessionIDs));
  }
}

function isRow(value: unknown): value is SessionRow {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record["v"] === SESSION_STORE_VERSION &&
    typeof record["sessionID"] === "string" &&
    record["sessionID"].length > 0 &&
    typeof record["vibeSessionId"] === "string" &&
    Array.isArray(record["deliveredFingerprints"]) &&
    record["deliveredFingerprints"].every((f) => typeof f === "string") &&
    Array.isArray(record["deliveredImages"])
  );
}

/** One JSON file, atomic replace, bounded rows/bytes. */
export class FileSessionStore implements SessionStore {
  constructor(private readonly path: string) {}

  load(): SessionRow[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    if (text.length > MAX_STORE_BYTES) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRow).slice(0, MAX_SESSION_ROWS);
  }

  save(rows: readonly SessionRow[], deletedSessionIDs: readonly string[] = []): void {
    // Re-read before writing so another process's rows survive (F3);
    // tombstones (this process's deletions) still win over disk copies.
    const merged = mergeRows(this.load(), rows, new Set(deletedSessionIDs));
    const tmp = join(this.path + ".tmp");
    writeFileSync(tmp, JSON.stringify(merged), "utf8");
    renameSync(tmp, this.path);
  }
}

export function sessionStorePath(configDir: string): string {
  return join(configDir, "vibe-agent-sessions.json");
}
