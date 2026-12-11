/**
 * Session titles (Phase 0, R2), adapted from PVLPM/opencode-vibe-agent
 * `src/title.ts` (MIT License; see NOTICE in this package).
 *
 * The provider-scoped `title` hook answers in place of a title model call:
 * Vibe's own title (arriving later as `session_info_update`) when cached,
 * else the first line of the request's first user message. Ownership -
 * whether a later Vibe title may replace what the host currently shows -
 * lives in `SessionRegistry` (`claimTitle`/`ownsTitle`/`adoptTitle`); a
 * title the user set themselves is never overwritten.
 */

import { textLines } from "./compaction.js";

export const MAX_TITLE_LENGTH = 100;

const GENERIC_TITLES = new Set([
  "new session",
  "new chat",
  "untitled",
  "vibe session",
  "opencode session",
]);

/**
 * One title line, or null when nothing usable remains: control characters
 * and markdown framing stripped, whitespace collapsed, wrapper text and
 * generic placeholders rejected, length capped.
 */
export function cleanTitle(raw: string): string | null {
  const withoutControls = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  const stripped = withoutControls
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+)+/, "")
    .replace(/^["'`]+/, "")
    .replace(/["'`]+$/, "")
    .trim();
  if (stripped.length === 0) return null;
  if (GENERIC_TITLES.has(stripped.toLowerCase())) return null;
  if (/<\/?(?:opencode-transcript|opencode-system|conversation-checkpoint|summary)>/i.test(stripped)) {
    return null;
  }
  return stripped.length > MAX_TITLE_LENGTH
    ? stripped.slice(0, MAX_TITLE_LENGTH).trim()
    : stripped;
}

function firstUserLine(content: unknown): string | undefined {
  for (const rawLine of textLines(content)) {
    for (const line of rawLine.split("\n")) {
      const trimmed = line
        .trim()
        .replace(/^<\/?(?:message|conversation|user)>/i, "")
        .replace(/<\/?(?:message|conversation|user)>$/i, "")
        .trim();
      if (trimmed.length === 0) continue;
      return trimmed;
    }
  }
  return undefined;
}

/**
 * Fallback title from a title request: the first usable line of its first
 * user message, else a fixed generic name. Never throws on odd shapes.
 */
export function fallbackTitle(messages: readonly unknown[] | undefined): string {
  if (messages !== undefined) {
    for (const message of messages) {
      if (typeof message !== "object" || message === null) continue;
      const record = message as { readonly role?: unknown; readonly content?: unknown };
      if (record["role"] !== "user") continue;
      const line = firstUserLine(record["content"]);
      if (line !== undefined) {
        return cleanTitle(line) ?? "Vibe session";
      }
    }
  }
  return "Vibe session";
}
