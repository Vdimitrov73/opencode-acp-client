/**
 * Neutralization of untrusted agent text (docs/architecture.md 9.5).
 *
 * Every string that originates from the agent (message text, reasoning, tool
 * output, diff bodies, plan entries) passes through here before it reaches a
 * `<Text>` node: terminal escape sequences would otherwise let the agent move
 * the cursor, rewrite scrollback or trigger OSC side effects.
 *
 * ASCII-only source; the patterns match raw control bytes, not literals.
 */

/** OSC: ESC ] ... (BEL | ESC \). */
const OSC_SEQUENCE = /\u001B\][\s\S]*?(?:\u0007|\u001B\\)/g;
/** CSI: ESC [ params intermediates final, plus the 8-bit C1 introducer (0x9B). */
const CSI_SEQUENCE = /\u001B\[[0-?]*[ -/]*[@-~]|\u009B[0-?]*[ -/]*[@-~]/g;
/** Two-byte escapes: ESC followed by a final byte. */
const ESCAPE_SEQUENCE = /\u001B[@-Z\\-_]/g;
/** Remaining C0 (except tab/newline), DEL and C1 control characters. */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/**
 * Remove ANSI escape sequences and stray control characters.
 * Non-string input (a malformed state snapshot) degrades to an empty string.
 */
export function stripAnsi(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    return "";
  }
  return input
    .replace(OSC_SEQUENCE, "")
    .replace(CSI_SEQUENCE, "")
    .replace(ESCAPE_SEQUENCE, "")
    .replace(CONTROL_CHARS, "")
    .replace(/\u001B/g, "");
}

/** Normalize line endings, then strip escapes and control characters. */
export function sanitizeText(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    return "";
  }
  return stripAnsi(input.replace(/\r\n?/g, "\n"));
}

/** Cap untrusted text, appending an explicit marker when something was cut. */
export function truncateText(input: string, maxChars: number): string {
  const text = typeof input === "string" ? input : "";
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return text.length === 0 ? "" : "...(truncated)";
  }
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n...(truncated)`;
}
