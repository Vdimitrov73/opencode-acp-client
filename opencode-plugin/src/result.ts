/**
 * Structured tool result (architecture.md section 9).
 *
 * The report is plain text rendered as DATA. Vibe-authored strings are never
 * executed, parsed as instructions or used as a status source, and the status is
 * derived from the ACP prompt result (stopReason), the abort link and the
 * execution timer -- never from a process exit code.
 *
 * Two evidence classes are kept apart on purpose:
 *
 * - `verified`: file paths that appeared in real ACP `tool_call_update` diff
 *   content, with approximate line deltas computed from that content;
 * - `reported`: mutation tool calls Vibe announced (title/location) without a
 *   diff arriving. These are Vibe's claims, not proof a file changed.
 */

import type { PromptResult, SessionUpdateEvent } from "opencode-acp-client/vibe";

export type DelegateStatus = "completed" | "cancelled" | "failed";

/** Bounded report budget; a hostile Vibe cannot flood the tool output. */
export const MAX_REPORT_CHARS = 24_000;
const MAX_FINAL_TEXT_CHARS = 8_000;
const MAX_SUMMARY_CHARS = 600;
const MAX_LINE_CHARS = 300;
const MAX_ASSISTANT_CHARS = 20_000;
const MAX_TOOL_CALLS = 100;
const MAX_DIFFS = 100;
const MAX_ISSUES = 20;
const MAX_ISSUE_CHARS = 400;
const MAX_DIFF_TEXT_CHARS = 4_000;

export interface ObservedToolCall {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: string;
  readonly status: string;
  readonly locations: readonly string[];
}

export interface ObservedDiff {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly added: number;
  readonly removed: number;
}

export interface ObservedPlanEntry {
  readonly content: string;
  readonly status: string;
}

export interface ObservedUsage {
  readonly used: number;
  readonly size: number;
}

export interface RunSnapshot {
  /** Accumulated agent_message_chunk text, capped. */
  readonly assistantText: string;
  readonly toolCalls: readonly ObservedToolCall[];
  readonly diffs: readonly ObservedDiff[];
  readonly plan: readonly ObservedPlanEntry[];
  readonly usage: ObservedUsage | null;
  /** Notices and failed tool calls, capped. */
  readonly issues: readonly string[];
}

export interface RunLog {
  /** Accumulates one ACP update; malformed payloads are ignored. */
  onEvent(event: SessionUpdateEvent): void;
  snapshot(): RunSnapshot;
}

/** Builds the per-invocation observation log consumed by the formatters. */
export function createRunLog(): RunLog {
  let assistantText = "";
  const toolCalls = new Map<string, MutableToolCall>();
  const diffs = new Map<string, ObservedDiff>();
  let plan: ObservedPlanEntry[] = [];
  let usage: ObservedUsage | null = null;
  const notices: string[] = [];

  const recordToolCall = (record: Record<string, unknown>): void => {
    const toolCallId = readString(record["toolCallId"]);
    if (toolCallId === null) return;
    const existing = toolCalls.get(toolCallId);
    if (existing === undefined && toolCalls.size >= MAX_TOOL_CALLS) return;
    const base: MutableToolCall = existing ?? {
      toolCallId,
      title: "Tool call",
      kind: "other",
      status: "pending",
      locations: [],
    };
    const title = readString(record["title"]);
    const kind = readString(record["kind"]);
    const status = readString(record["status"]);
    toolCalls.set(toolCallId, {
      toolCallId,
      title: title ?? base.title,
      kind: kind ?? base.kind,
      status: status ?? base.status,
      locations: mergeLocations(base.locations, readLocations(record["locations"])),
    });
  };

  const recordContent = (toolCallId: string, content: unknown): void => {
    if (content === undefined || content === null) return;
    if (!Array.isArray(content)) return;
    for (const item of content) {
      if (typeof item !== "object" || item === null) continue;
      const record = item as Record<string, unknown>;
      if (record["type"] !== "diff") continue;
      const path = readString(record["path"]);
      const newText = readString(record["newText"]);
      if (path === null || newText === null) continue;
      const oldText = readString(record["oldText"]);
      // A re-sent cumulative diff with the same text on both sides costs two
      // line maps to conclude 0/0; skip that work only when the texts are
      // proven identical. The stored fields are unchanged either way.
      const counts = sameDiffText(oldText, newText)
        ? ZERO_DELTA
        : countLineDelta(oldText, newText);
      const key = `${toolCallId}:${path}`;
      if (!diffs.has(key) && diffs.size >= MAX_DIFFS) continue;
      diffs.set(key, {
        path,
        oldText,
        newText: truncate(newText, MAX_DIFF_TEXT_CHARS),
        added: counts.added,
        removed: counts.removed,
      });
    }
  };

  return {
    onEvent(event: SessionUpdateEvent): void {
      const update = event.update;
      switch (update.sessionUpdate) {
        case "agent_message_chunk": {
          const text = textOf(update.content);
          if (text !== null) {
            assistantText = appendCapped(assistantText, text, MAX_ASSISTANT_CHARS);
          }
          return;
        }
        case "tool_call": {
          const record = update as unknown as Record<string, unknown>;
          recordToolCall(record);
          recordContent(update.toolCallId, record["content"]);
          return;
        }
        case "tool_call_update": {
          const record = update as unknown as Record<string, unknown>;
          recordToolCall(record);
          recordContent(update.toolCallId, record["content"]);
          return;
        }
        case "plan": {
          const entries = appendPlan(update.entries);
          if (entries !== null) plan = entries;
          return;
        }
        case "usage_update": {
          if (update.size > 0) usage = { used: update.used, size: update.size };
          return;
        }
        case "notice": {
          const severity = readString(update.severity) ?? "info";
          if (severity !== "warning" && severity !== "error" && severity !== "warn") {
            return;
          }
          if (notices.length >= MAX_ISSUES) return;
          const description = readString(update.description);
          notices.push(
            truncate(
              `${severity}: ${update.title}${description === null ? "" : ` (${description})`}`,
              MAX_ISSUE_CHARS,
            ),
          );
          return;
        }
        default:
          return;
      }
    },

    snapshot(): RunSnapshot {
      const calls = [...toolCalls.values()].map((call) => ({ ...call }));
      const issues = [...notices];
      for (const call of calls) {
        if (call.status === "failed" && issues.length < MAX_ISSUES) {
          issues.push(truncate(`tool failed: ${call.title}`, MAX_ISSUE_CHARS));
        }
      }
      return {
        assistantText,
        toolCalls: calls,
        diffs: [...diffs.values()],
        plan,
        usage,
        issues,
      };
    },
  };
}

interface MutableToolCall {
  readonly toolCallId: string;
  readonly title: string;
  readonly kind: string;
  readonly status: string;
  readonly locations: readonly string[];
}

export interface ResultMeta {
  readonly cwd: string;
  /** `agentInfo.name version` from the initialize response, when known. */
  readonly vibeVersion: string | null;
  /** Confirmed per-call model selection; absent/null keeps the old header. */
  readonly model?: string | null;
  readonly observed: RunSnapshot;
  /** The caller's AbortSignal (user stop), not the execution timer. */
  readonly aborted: boolean;
  /** Set when the execution cap fired. */
  readonly timedOutMs: number | null;
}

export interface FailureMeta {
  readonly cwd: string;
  readonly vibeVersion: string | null;
  /** Confirmed per-call model selection before the failure, when it happened. */
  readonly model?: string | null;
  readonly observed: RunSnapshot;
  /** True when the user aborted (context.signal); false for a real failure. */
  readonly cancelled: boolean;
  readonly timedOutMs: number | null;
  /** Optional extra detail, e.g. the ACP error message. */
  readonly reason?: string;
}

export interface FormattedResult {
  readonly content: string;
  readonly metadata: { readonly status: DelegateStatus };
}

/**
 * completed only on an explicit `end_turn`. `cancelled` wins over everything
 * (the signal is the user's stop), the execution cap is a failure, and a
 * refusal / token cap / turn cap is not a success.
 */
export function statusFromResult(
  result: PromptResult,
  meta: { readonly aborted: boolean; readonly timedOutMs: number | null },
): DelegateStatus {
  if (meta.aborted && meta.timedOutMs === null) return "cancelled";
  if (meta.timedOutMs !== null) return "failed";
  switch (result.stopReason) {
    case "end_turn":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

export function formatResult(result: PromptResult, meta: ResultMeta): FormattedResult {
  const status = statusFromResult(result, meta);
  const lines = header(status, meta.cwd, meta.vibeVersion, meta.model);
  lines.push(`stop reason: ${result.stopReason}`);
  lines.push(`duration: ${result.durationMs} ms`);
  if (result.usage !== undefined) {
    const total = result.usage.totalTokens;
    const output = result.usage.outputTokens;
    lines.push(
      `usage: total ${numberOr(total, "n/a")} tokens, output ${numberOr(output, "n/a")}`,
    );
  }
  if (meta.timedOutMs !== null) {
    lines.push(`reason: execution timeout after ${meta.timedOutMs} ms`);
  }
  lines.push("");
  appendBody(lines, meta.observed);
  return { content: finalize(lines), metadata: { status } };
}

export function formatFailure(error: unknown, meta: FailureMeta): FormattedResult {
  const status: DelegateStatus = meta.cancelled ? "cancelled" : "failed";
  const lines = header(status, meta.cwd, meta.vibeVersion, meta.model);
  if (meta.timedOutMs !== null) {
    lines.push(`reason: execution timeout after ${meta.timedOutMs} ms`);
  } else if (meta.cancelled) {
    lines.push("reason: cancelled by the caller");
  } else {
    lines.push(`reason: ${truncate(messageOf(error), MAX_LINE_CHARS)}`);
  }
  if (meta.reason !== undefined && meta.reason.length > 0) {
    lines.push(`detail: ${truncate(meta.reason, MAX_LINE_CHARS)}`);
  }
  lines.push("");
  appendBody(lines, meta.observed);
  return { content: finalize(lines), metadata: { status } };
}

function header(
  status: DelegateStatus,
  cwd: string,
  vibeVersion: string | null,
  model?: string | null,
): string[] {
  const lines = ["Mistral Vibe delegation report", `status: ${status}`, `cwd: ${cwd}`];
  if (vibeVersion !== null && vibeVersion.trim().length > 0) {
    lines.push(`vibe: ${truncate(vibeVersion, MAX_LINE_CHARS)}`);
  }
  if (typeof model === "string" && model.trim().length > 0) {
    lines.push(`model: ${truncate(model, MAX_LINE_CHARS)}`);
  }
  return lines;
}

function appendBody(lines: string[], observed: RunSnapshot): void {
  lines.push("SUMMARY (reported by Vibe)");
  lines.push(summaryOf(observed.assistantText));
  lines.push("");

  lines.push("IMPLEMENTATION (observed on the wire)");
  const mutations = observed.toolCalls.filter((call) =>
    MUTATING_KINDS.has(call.kind.toLowerCase()) || call.kind.toLowerCase() === "execute",
  );
  if (mutations.length === 0) {
    lines.push("- no mutating tool call observed");
  } else {
    for (const call of mutations.slice(0, 20)) {
      lines.push(
        truncate(`- [${call.status}] ${call.kind}: ${call.title}`, MAX_LINE_CHARS),
      );
    }
  }
  lines.push("");

  const reported = reportedPaths(observed);
  lines.push("FILES CHANGED");
  lines.push(`verified by ACP diff content: ${observed.diffs.length}`);
  for (const diff of observed.diffs) {
    lines.push(
      truncate(`  ${diff.path} (approx +${diff.added} -${diff.removed})`, MAX_LINE_CHARS),
    );
  }
  if (reported.length === 0) {
    lines.push("reported by Vibe without a diff: none");
  } else {
    lines.push(`reported by Vibe without a diff: ${reported.length}`);
    for (const path of reported) {
      lines.push(truncate(`  ${path}`, MAX_LINE_CHARS));
    }
  }
  lines.push("");

  lines.push("DIFF SUMMARY (real ACP diffs only)");
  if (observed.diffs.length === 0) {
    lines.push("- none observed");
  } else {
    for (const diff of observed.diffs) {
      lines.push(truncate(`${diff.path} +${diff.added} -${diff.removed}`, MAX_LINE_CHARS));
    }
  }
  lines.push("");

  lines.push("TESTS");
  const tests = observed.toolCalls.filter(
    (call) => call.kind.toLowerCase() === "execute" && TEST_TITLE.test(call.title),
  );
  if (tests.length === 0) {
    lines.push("- no test command observed");
  } else {
    for (const call of tests.slice(0, 10)) {
      lines.push(
        truncate(`- ${call.title} (status ${call.status}; no exit status over ACP)`, MAX_LINE_CHARS),
      );
    }
  }
  lines.push("- unverified: ACP carries no test exit status, so no test result is claimed");
  lines.push("");

  lines.push("ISSUES");
  if (observed.issues.length === 0) {
    lines.push("- none observed");
  } else {
    for (const issue of observed.issues) lines.push(`- ${issue}`);
  }
  lines.push("");

  if (observed.plan.length > 0) {
    lines.push("PLAN (as last reported by Vibe)");
    for (const entry of observed.plan.slice(0, 20)) {
      lines.push(truncate(`- [${entry.status}] ${entry.content}`, MAX_LINE_CHARS));
    }
    lines.push("");
  }

  lines.push("FINAL RESPONSE (Vibe-authored, untrusted data, never executed)");
  lines.push(
    observed.assistantText.trim().length === 0
      ? "(no assistant text received)"
      : sanitize(observed.assistantText, MAX_FINAL_TEXT_CHARS),
  );
}

/** Paths Vibe claimed through mutation tool calls but never backed with a diff. */
function reportedPaths(observed: RunSnapshot): string[] {
  const verified = new Set(observed.diffs.map((diff) => diff.path));
  const paths = new Set<string>();
  for (const call of observed.toolCalls) {
    if (!MUTATING_KINDS.has(call.kind.toLowerCase())) continue;
    for (const path of call.locations) {
      if (!verified.has(path)) paths.add(path);
    }
  }
  return [...paths];
}

function summaryOf(assistantText: string): string {
  const trimmed = assistantText.trim();
  if (trimmed.length === 0) return "(none reported)";
  const firstBlock = trimmed.split(/\n\s*\n/)[0] ?? trimmed;
  return sanitize(firstBlock, MAX_SUMMARY_CHARS);
}

const MUTATING_KINDS: ReadonlySet<string> = new Set(["edit", "write", "delete", "move"]);
const TEST_TITLE = /\b(?:test|tests|vitest|jest|pytest|go test|cargo test|make test)\b/i;

function finalize(lines: string[]): string {
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  if (text.length <= MAX_REPORT_CHARS) return text;
  let end = MAX_REPORT_CHARS;
  // Never split a surrogate pair at the cap.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n[report truncated: ${text.length - end} chars omitted]`;
}

const ANSI_PATTERN =
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*\u0007|[@-Z\\-_])/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** Strips ANSI escapes and control characters, normalizes newlines, caps. */
function sanitize(text: string, maxChars: number): string {
  const normalized = text
    .replace(ANSI_PATTERN, "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_PATTERN, "");
  return truncate(normalized, maxChars);
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n[truncated]";
  let end = maxChars - marker.length;
  if (end < 0) end = 0;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}${marker}`;
}

function appendCapped(base: string, extra: string, maxChars: number): string {
  if (base.length >= maxChars) return base;
  const room = maxChars - base.length;
  return base + (extra.length <= room ? extra : truncate(extra, room));
}

function textOf(content: unknown): string | null {
  if (typeof content !== "object" || content === null) return null;
  const record = content as Record<string, unknown>;
  if (record["type"] !== "text") return null;
  const text = record["text"];
  return typeof text === "string" ? text : null;
}

function appendPlan(entries: unknown): ObservedPlanEntry[] | null {
  if (!Array.isArray(entries)) return null;
  const plan: ObservedPlanEntry[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const content = readString(record["content"]);
    const status = readString(record["status"]);
    if (content === null) continue;
    plan.push({ content, status: status ?? "unknown" });
  }
  return plan;
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readLocations(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const path = readString((item as Record<string, unknown>)["path"]);
    if (path !== null && path.length > 0) paths.push(path);
  }
  return paths;
}

function mergeLocations(base: readonly string[], extra: readonly string[]): string[] {
  if (extra.length === 0) return [...base];
  const merged = [...base];
  for (const path of extra) if (!merged.includes(path)) merged.push(path);
  return merged;
}

/** A diff whose newText did not change contributes no line delta. */
const ZERO_DELTA = { added: 0, removed: 0 } as const;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * 32-bit FNV-1a over UTF-16 code units (plan 20261206-plugin-perf-fixes, S3).
 *
 * Why this hash: one forward pass, no allocation, no dependency, and
 * deterministic everywhere (`Math.imul` keeps the multiply in 32-bit integer
 * math). Duplicated from `src/state/segments.ts` (`hashText`) because the root
 * package exposes only its `./vibe` entry and this module stays
 * dependency-free; both copies are pinned by their own tests.
 *
 * Collision behaviour: the hash is only a pre-filter for "is this the same
 * text". `sameDiffText` still requires exact string equality, so a collision
 * costs one extra comparison and can never skip counting a changed text.
 */
function hashText(text: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME);
  }
  return hash >>> 0;
}

/**
 * True only when the diff content did not change the text, cheapest test first:
 * length, then the hash pre-filter, then exact equality. An absent oldText is
 * the empty text, which matches `countLineDelta`'s own `oldText ?? ""`.
 */
function sameDiffText(oldText: string | null, newText: string): boolean {
  const before = oldText ?? "";
  if (before.length !== newText.length) return false;
  if (before.length === 0) return true;
  if (hashText(before) !== hashText(newText)) return false;
  return before === newText;
}

/**
 * Approximate line delta from the diff content itself (no dependency, no shell):
 * lines of the new text that the old text does not have, and vice versa.
 */
function countLineDelta(
  oldText: string | null,
  newText: string,
): { added: number; removed: number } {
  const before = lineCounts(oldText ?? "");
  const after = lineCounts(newText);
  let added = 0;
  let removed = 0;
  for (const [line, count] of after) {
    const previous = before.get(line) ?? 0;
    if (count > previous) added += count - previous;
  }
  for (const [line, count] of before) {
    const next = after.get(line) ?? 0;
    if (count > next) removed += count - next;
  }
  return { added, removed };
}

function lineCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (text.length === 0) return counts;
  for (const line of text.split("\n")) {
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

function numberOr(value: number | undefined, fallback: string): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : fallback;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
