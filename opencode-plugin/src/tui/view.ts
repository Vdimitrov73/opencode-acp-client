/**
 * Presentation model for the Vibe activity panel (architecture.md rev 2
 * section 10.2). Pure functions: the Solid component only maps these lines to
 * `<text>` children, so narrow rendering, section ordering, in-place plan
 * updates, usage de-duplication and the completion summary are unit-testable
 * without a renderer (creating JSX elements outside a renderer throws, see
 * research/tui-api.md (b)).
 *
 * No markdown render facility exists on the 2.4.1 TUI context (only
 * `markdown.registerCodeBlockRenderer`), so assistant output is rendered as
 * sanitized plain text.
 *
 * Reasoning text is never rendered: `reasoning_activity` contributes the
 * literal "Reasoning" line only.
 */

import type { InvocationModel, ToolModel } from "./model.js";

export const COMPACT_WIDTH = 60;
const MAX_ASSISTANT_LINES = 40;
const MAX_DIFF_LINES = 6;
const MAX_LINES = 400;

export interface PanelViewOptions {
  readonly width: number;
  readonly now: number;
  readonly invocations: readonly InvocationModel[];
  readonly historyExpired: boolean;
  readonly keybindConflict: boolean;
}

export interface PanelView {
  readonly compact: boolean;
  readonly lines: readonly string[];
  readonly footer: string;
}

/**
 * Every character class `plain` rewrites: terminal escapes, C0/DEL/C1 controls
 * (replaced by a space or dropped) and trailing spaces/tabs.
 */
const PLAIN_DIRTY = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f]|[ \t]+$/;

/** Strips control characters and terminal escapes defensively (layer 2 already does this). */
export function plain(text: string): string {
  // Clean lines are the overwhelming majority: returning the input reference
  // keeps string identity, so `<For>` skips re-rendering unchanged rows.
  if (!PLAIN_DIRTY.test(text)) return text;
  const withoutEscapes = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  let out = "";
  for (const char of withoutEscapes) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      out += " ";
      continue;
    }
    if (code >= 0x80 && code <= 0x9f) continue;
    out += char;
  }
  return out.replace(/[ \t]+$/g, "");
}

function truncate(text: string, width: number): string {
  if (text.length <= width) return text;
  if (width <= 3) return text.slice(0, width);
  return `${text.slice(0, width - 3)}...`;
}

function shortId(id: string): string {
  return id.length <= 8 ? id : id.slice(0, 8);
}

function elapsed(startedAt: number, now: number): string {
  const totalSeconds = Math.max(0, Math.floor((now - startedAt) / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function group(value: number): string {
  return String(Math.floor(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function planMarker(status: string): string {
  if (status === "completed") return "[x]";
  if (status === "in_progress") return "[>]";
  return "[ ]";
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

/** True when the UTF-16 code unit is one String#trim removes (WhiteSpace + LineTerminator). */
function isTrimmedCode(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** `splitLines`'s filter predicate for the segment [start, end), without slicing it. */
function hasContent(text: string, start: number, end: number): boolean {
  for (let index = end - 1; index >= start; index -= 1) {
    if (!isTrimmedCode(text.charCodeAt(index))) return true;
  }
  return false;
}

/**
 * Last `count` non-empty lines, identical to `splitLines(text).slice(-count)`.
 * The backward scan locates the start of that tail with lastIndexOf, so only
 * the rendered tail is split instead of the whole (up to 20k char) assistant
 * buffer on every render. Exported for the view equivalence tests.
 */
export function tail(text: string, count: number): string[] {
  if (count <= 0) return [];
  let end = text.length;
  let found = 0;
  let cut = 0;
  while (end > 0) {
    const separator = text.lastIndexOf("\n", end - 1);
    const start = separator + 1;
    if (hasContent(text, start, end)) {
      found += 1;
      if (found === count) {
        cut = start;
        break;
      }
    }
    end = separator;
  }
  return splitLines(cut === 0 ? text : text.slice(cut));
}

function diffLines(tool: ToolModel): string[] {
  const diff = tool.diff;
  if (diff === undefined) return [];
  const out = [`    diff ${diff.path} +${group(diff.added)} -${group(diff.removed)}`];
  const added = splitLines(diff.newText).slice(0, MAX_DIFF_LINES);
  const removed = splitLines(diff.oldText ?? "").slice(0, MAX_DIFF_LINES);
  for (const line of removed) out.push(`    - ${line}`);
  for (const line of added) out.push(`    + ${line}`);
  return out.slice(0, MAX_DIFF_LINES + 1);
}

function selectorLines(
  selected: InvocationModel,
  invocations: readonly InvocationModel[],
): string[] {
  if (invocations.length < 2) return [];
  const out = [`Invocations (${invocations.length}):`];
  for (const invocation of invocations) {
    const marker = invocation.invocationId === selected.invocationId ? "*" : " ";
    out.push(`  ${marker} ${shortId(invocation.invocationId)} [${invocation.status}]`);
  }
  return out;
}

function usageLine(model: InvocationModel): string | undefined {
  const usage = model.usage;
  if (usage === undefined) return undefined;
  const cost =
    usage.cost === null
      ? ""
      : `  cost ${usage.cost.amount.toFixed(3)} ${usage.cost.currency}`;
  return `Usage: ${group(usage.contextUsed)}/${group(usage.contextSize)} tokens${cost}`;
}

function summaryLines(model: InvocationModel, now: number): string[] {
  if (!model.closed) return [];
  const out = [`Result: ${model.status} in ${elapsed(model.startedAt, now)}`];
  if (model.stopReason !== undefined) out.push(`  stop reason: ${model.stopReason}`);
  if (model.exitCode !== undefined && model.exitCode !== null) {
    out.push(`  exit code: ${model.exitCode}`);
  }
  if (model.files.length > 0) {
    out.push(`  files: ${model.files.join(", ")}`);
  }
  for (const error of model.errors) out.push(`  error: ${error}`);
  const finalText = model.finalText ?? model.assistant;
  if (finalText.length > 0) {
    const lines = tail(finalText, 3);
    out.push("  final response:");
    for (const line of lines) out.push(`    ${line}`);
  }
  const usage = usageLine(model);
  if (usage !== undefined) out.push(`  ${usage}`);
  return out;
}

/** Builds the full ordered feed for one selected invocation. */
export function buildPanelView(
  selected: InvocationModel,
  options: PanelViewOptions,
): PanelView {
  const width = Math.max(20, Math.floor(options.width));
  const compact = options.width < COMPACT_WIDTH;
  const lines: string[] = [];

  lines.push(
    truncate(`Vibe activity [${selected.status}] ${shortId(selected.invocationId)}`, width),
  );
  lines.push(
    truncate(
      `session ${selected.opencodeSessionID} | elapsed ${elapsed(selected.startedAt, options.now)}`,
      width,
    ),
  );
  const header: string[] = [];
  if (selected.agentName !== undefined || selected.agentVersion !== undefined) {
    header.push(
      `Vibe ${[selected.agentName, selected.agentVersion].filter((part) => part !== undefined).join(" ")}`,
    );
  }
  if (!compact && selected.cwd !== undefined) header.push(`cwd ${selected.cwd}`);
  if (header.length > 0) lines.push(truncate(header.join(" | "), width));

  lines.push(...selectorLines(selected, options.invocations).map((line) => truncate(line, width)));
  if (options.historyExpired) {
    lines.push(truncate("Note: history expired - showing the latest snapshot", width));
  }
  if (options.keybindConflict) {
    lines.push(truncate("Note: shortcut already in use - use /vibe-activity", width));
  }

  lines.push(truncate(`Activity: ${selected.activity || "waiting for events"}`, width));

  if (selected.plan.length > 0) {
    lines.push("Plan:");
    for (const entry of selected.plan) {
      lines.push(truncate(`  ${planMarker(entry.status)} ${entry.content}`, width));
    }
  }

  if (selected.assistant.length > 0) {
    lines.push("Assistant:");
    for (const line of tail(selected.assistant, MAX_ASSISTANT_LINES)) {
      lines.push(truncate(`  ${line}`, width));
    }
  }

  if (selected.tools.length > 0) {
    lines.push("Tools:");
    for (const tool of selected.tools) {
      const kind = tool.kind.length > 0 ? tool.kind : "tool";
      const suffix = tool.path === undefined ? "" : ` ${tool.path}`;
      lines.push(
        truncate(`  - ${tool.title} (${kind}, ${tool.status})${suffix}`, width),
      );
      if (tool.error !== undefined) lines.push(truncate(`    error: ${tool.error}`, width));
      // Completed tools stay collapsed; only a running/failed tool previews a diff.
      if (!compact && tool.status !== "completed") {
        for (const line of diffLines(tool)) lines.push(truncate(line, width));
      }
    }
  }

  if (selected.permissions.length > 0) {
    lines.push("Permissions:");
    for (const permission of selected.permissions) {
      const kind = permission.kind.length > 0 ? permission.kind : "request";
      lines.push(
        truncate(`  - ${permission.title} (${kind}): ${permission.state}`, width),
      );
    }
    lines.push(truncate("  informational only - the permission bridge decides", width));
  }

  const usage = usageLine(selected);
  if (usage !== undefined) lines.push(truncate(usage, width));

  for (const line of summaryLines(selected, options.now)) {
    lines.push(truncate(line, width));
  }

  return {
    compact,
    lines: lines.slice(-MAX_LINES).map((line) => plain(line)),
    footer: compact
      ? "/vibe-activity toggle | up/down scroll"
      : "/vibe-activity toggle | up/down scroll | [ ] invocation | close releases only",
  };
}

/**
 * Panel close is a local release: the host owns the panel and closing it never
 * cancels Vibe (there is deliberately no RPC or abort path here).
 */
export function closePanel(input: { close(): void }): void {
  input.close();
}
