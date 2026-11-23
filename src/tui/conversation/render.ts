/**
 * Pure markdown / code / diff -> ANSI string helpers for the conversation view.
 *
 * Pipeline (docs/research/tui-stack.md section 5): marked tokenizes plain text,
 * marked-terminal renders prose to ANSI, and fenced code blocks are routed to
 * emphasize so one highlighter (highlight.js) produces the escape sequences.
 * Diffs are computed with `diff.diffLines` and colored line by line here.
 *
 * Everything agent-authored is sanitized first (see sanitize.ts). Nothing in
 * this module performs I/O and every function is safe to call with malformed
 * input: the TUI must render a damaged snapshot instead of crashing.
 */

import { diffLines } from "diff";
import { Marked, type MarkedOptions } from "marked";
import TerminalRenderer from "marked-terminal";

import { sanitizeText, truncateText } from "./sanitize.js";

export const DEFAULT_MARKDOWN_WIDTH = 80;
export const MAX_DIFF_LINES = 200;
export const MAX_CACHED_MARKDOWN = 512;
export const MAX_RAW_VALUE_CHARS = 2_000;

const RESET = "\u001B[0m";
const GREEN = "\u001B[32m";
const RED = "\u001B[31m";
const DIM = "\u001B[2m";

interface EmphasizeResultLike {
  readonly value: string;
}

interface EmphasizeLike {
  highlight(language: string, value: string): EmphasizeResultLike;
  registered(aliasOrName: string): boolean;
}

interface EmphasizeModuleLike {
  readonly common: Readonly<Record<string, unknown>>;
  readonly createEmphasize: (
    grammars?: Readonly<Record<string, unknown>> | null,
  ) => EmphasizeLike;
}

// emphasize's published types transitively reference `lib="dom"` (via
// highlight.js), which injects DOM globals into this Node-only program and
// breaks unrelated stream types. A computed specifier keeps TypeScript from
// loading that chain while Node still resolves the real ESM package; the
// top-level await is supported on the Node >= 20 baseline.
const emphasizeModule = (await import("emphasize" as string)) as unknown as EmphasizeModuleLike;
const emphasize = emphasizeModule.createEmphasize(emphasizeModule.common);

/**
 * Highlight a code block with emphasize. Unknown or absent languages fall back
 * to the plain (sanitized) source so a fence never loses its contents.
 */
export function renderCode(code: string, lang: string | null = null): string {
  const source = sanitizeText(code);
  if (source.length === 0) {
    return "";
  }
  const language =
    typeof lang === "string" ? (lang.trim().split(/\s+/)[0] ?? "") : "";
  if (language.length === 0 || !emphasize.registered(language)) {
    return source;
  }
  try {
    return emphasize.highlight(language, source).value;
  } catch {
    return source;
  }
}

function createRenderer(width: number): TerminalRenderer {
  const renderer = new TerminalRenderer({ reflowText: false, width });
  // marked-terminal's own `code` renderer uses cli-highlight; override it so
  // code blocks get emphasize's highlight.js output plus the 4-space indent
  // and blank line the rest of the renderer expects.
  renderer.code = function codeBlock(
    codeOrToken: string | { readonly text: string; readonly lang?: string },
    lang?: string,
  ): string {
    const isToken = typeof codeOrToken === "object" && codeOrToken !== null;
    const source = isToken ? codeOrToken.text : codeOrToken;
    const language = isToken ? codeOrToken.lang : lang;
    if (typeof source !== "string") {
      return "";
    }
    const highlighted = renderCode(source, typeof language === "string" ? language : null);
    const indented = highlighted
      .split("\n")
      .map((line) => (line.length === 0 ? line : `    ${line}`))
      .join("\n");
    return `${indented}\n\n`;
  };
  return renderer;
}

const markedByWidth = new Map<number, Marked>();

function markedFor(width: number): Marked {
  const normalized = Number.isFinite(width) && width > 0 ? Math.floor(width) : DEFAULT_MARKDOWN_WIDTH;
  const existing = markedByWidth.get(normalized);
  if (existing !== undefined) {
    return existing;
  }
  const instance = new Marked();
  // `renderer` is accepted by marked at runtime but omitted from MarkedOptions
  // (the global `marked.use()` path would enumerate the renderer instance).
  instance.setOptions({
    renderer: createRenderer(normalized),
  } as unknown as MarkedOptions);
  markedByWidth.set(normalized, instance);
  return instance;
}

/** Render markdown to an ANSI string. Never throws. */
export function renderMarkdown(
  text: string,
  width: number = DEFAULT_MARKDOWN_WIDTH,
): string {
  const source = sanitizeText(text);
  if (source.trim().length === 0) {
    return "";
  }
  try {
    const rendered = markedFor(width).parse(source);
    return typeof rendered === "string" ? rendered.replace(/\n+$/, "") : source;
  } catch {
    return source;
  }
}

const markdownCache = new Map<string, string>();

/**
 * Cache one rendered markdown body. Only finalized segments may use this: their
 * text never changes, so `entryId:segmentId` is a stable key. Live segments must
 * call `renderMarkdown` directly.
 */
export function renderMarkdownCached(
  cacheKey: string,
  text: string,
  width: number = DEFAULT_MARKDOWN_WIDTH,
): string {
  const key = `${width}:${cacheKey}`;
  const hit = markdownCache.get(key);
  if (hit !== undefined) {
    return hit;
  }
  const value = renderMarkdown(text, width);
  if (markdownCache.size >= MAX_CACHED_MARKDOWN) {
    const oldest = markdownCache.keys().next().value;
    if (oldest !== undefined) {
      markdownCache.delete(oldest);
    }
  }
  markdownCache.set(key, value);
  return value;
}

/** Test/session hook: drop every cached markdown body. */
export function clearMarkdownCache(): void {
  markdownCache.clear();
}

interface DiffLine {
  readonly kind: "context" | "added" | "removed";
  readonly text: string;
}

function splitPartLines(value: string): readonly string[] {
  const lines = value.split("\n");
  const last = lines[lines.length - 1];
  if (last === "") {
    lines.pop();
  }
  return lines;
}

function collectDiffLines(before: string, after: string): readonly DiffLine[] {
  const lines: DiffLine[] = [];
  for (const part of diffLines(before, after)) {
    const kind: DiffLine["kind"] = part.added
      ? "added"
      : part.removed
        ? "removed"
        : "context";
    for (const text of splitPartLines(part.value)) {
      lines.push({ kind, text });
    }
  }
  return lines;
}

/**
 * Compute a line diff and color it: green `+`, red `-`, dim context.
 * Long diffs are capped with an explicit `...` marker.
 */
export function renderDiff(
  oldText: string | null,
  newText: string,
  maxLines: number = MAX_DIFF_LINES,
): string {
  const before = sanitizeText(typeof oldText === "string" ? oldText : "");
  const after = sanitizeText(typeof newText === "string" ? newText : "");
  const limit = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : MAX_DIFF_LINES;
  const lines = collectDiffLines(before, after);
  const visible = lines.slice(0, limit);
  const rendered = visible.map((line) => {
    if (line.kind === "added") {
      return `${GREEN}+ ${line.text}${RESET}`;
    }
    if (line.kind === "removed") {
      return `${RED}- ${line.text}${RESET}`;
    }
    return `${DIM}  ${line.text}${RESET}`;
  });
  if (lines.length > visible.length) {
    rendered.push(`${DIM}  ... ${lines.length - visible.length} more lines${RESET}`);
  }
  return rendered.join("\n");
}

/** Human-readable rendering of an untrusted JSON-ish tool argument value. */
export function formatValue(value: unknown, maxChars: number = MAX_RAW_VALUE_CHARS): string {
  let text: string;
  try {
    const serialized = JSON.stringify(value, null, 2);
    text = typeof serialized === "string" ? serialized : String(value);
  } catch {
    text = String(value);
  }
  return truncateText(sanitizeText(text), maxChars);
}
