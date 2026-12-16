/**
 * Deterministic host compaction summary (Tier 1), adapted from
 * PVLPM/opencode-vibe-agent `src/acp/compaction.ts` (MIT License; see
 * NOTICE in this package). Vibe's own summary never crosses ACP, so the
 * checkpoint OpenCode stores is written from the compaction request itself:
 * the objective the conversation opened with, any previously carried
 * summary, and the newest user asks. No model call is made and nothing is
 * stored by this plugin.
 */

/** One request message as the `compaction` hook carries it. */
export interface CompactMessage {
  readonly role?: unknown;
  readonly content?: unknown;
}

/** The longest objective the summary carries. */
const OBJECTIVE_MAX = 800;
/** The longest one recent ask carries. */
const RECENT_MAX = 300;
/** How many of the newest asks the summary keeps. */
const RECENT_KEPT = 3;
/** The longest earlier summary a later one carries forward. */
const PREVIOUS_MAX = 2_000;
/** What one line says when the request carried no user text to draw on. */
const EMPTY = "Earlier conversation, summarized before compaction.";

/** Answered when the summary render itself fails; never fails the turn. */
export const COMPACTION_FALLBACK =
  "Earlier conversation, summarized before compaction. The summary's text could not be " +
  "read from this request.";

/** Text lines of one message content (string or parts); reasoning is skipped. */
export function textLines(content: unknown): string[] {
  if (typeof content === "string") return content.length === 0 ? [] : [content];
  if (!Array.isArray(content)) return [];
  const lines: string[] = [];
  for (const part of content as ReadonlyArray<Record<string, unknown>>) {
    if (part["type"] === "text" && typeof part["text"] === "string") {
      lines.push(part["text"]);
    } else if (part["type"] === "file") {
      const mediaType = typeof part["mediaType"] === "string" ? part["mediaType"] : "unknown";
      lines.push(`[attachment: ${mediaType}]`);
    }
    // reasoning and tool parts carry no ask text for the summary.
  }
  return lines;
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 3) return text.slice(0, max);
  return `${text.slice(0, max - 3)}...`;
}

/**
 * One request message's own text, or none: another role carries no ask, and a
 * compaction checkpoint is the host's earlier summary rather than user text.
 */
function asked(message: CompactMessage): string | undefined {
  if (message.role !== "user") return undefined;
  const lines = textLines(message.content)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const first = lines[0];
  if (first === undefined || first.startsWith("<conversation-checkpoint>")) return undefined;
  return lines.join("\n");
}

/**
 * A summary's own body: its labels are the shape rather than the content, so
 * a summary carried into the next one does not nest a second copy of them.
 */
function body(summary: string): string {
  const labels = new Set(["Objective:", "Earlier summary:", "Latest requests:"]);
  return summary
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && trimmed !== EMPTY && !labels.has(trimmed);
    })
    .join("\n");
}

/** The summary an earlier checkpoint in this request already carries. */
function earlier(messages: ReadonlyArray<CompactMessage>): string | undefined {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = textLines(message.content).join("\n");
    const open = text.indexOf("<summary>");
    if (open < 0) continue;
    const close = text.indexOf("</summary>", open);
    if (close < 0) continue;
    const carried = body(cut(text.slice(open + "<summary>".length, close).trim(), PREVIOUS_MAX));
    if (carried.length > 0) return carried;
  }
  return undefined;
}

/**
 * The deterministic, bounded summary handed to OpenCode for a compaction:
 * the objective, then the newest asks the conversation ended on. A request
 * that already opens with a checkpoint carries that summary forward.
 */
export function compactSummary(messages: ReadonlyArray<CompactMessage>): string {
  const asks: string[] = [];
  for (const message of messages) {
    const text = asked(message);
    if (text !== undefined) asks.push(text);
  }
  const previous = earlier(messages);
  const objective = asks[0];
  if (previous === undefined && objective === undefined) return EMPTY;
  const recent = (previous === undefined ? asks.slice(1) : asks).slice(-RECENT_KEPT);
  const lines = [EMPTY, ""];
  if (previous !== undefined) lines.push("Earlier summary:", previous);
  else lines.push("Objective:", cut(objective ?? "", OBJECTIVE_MAX));
  if (recent.length > 0) {
    lines.push("", "Latest requests:", ...recent.map((text) => `- ${cut(text, RECENT_MAX)}`));
  }
  return lines.join("\n");
}
