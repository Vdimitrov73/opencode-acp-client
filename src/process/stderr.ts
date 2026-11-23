/**
 * Bounded stderr capture for the agent subprocess.
 *
 * stdout carries ACP protocol bytes and is never read here; stderr is
 * diagnostics only. The capture keeps a byte-capped tail so a chatty agent
 * cannot grow the client's memory, while startup and crash errors can still
 * quote the last lines the agent printed.
 */

export const DEFAULT_STDERR_CAPACITY_BYTES = 64 * 1024;
export const DEFAULT_STDERR_LINE_CAP_BYTES = 8 * 1024;

const LINE_BREAK = /\r\n|\n|\r/;

export class StderrCapture {
  private readonly lines: string[] = [];
  private pending = "";
  private bytes = 0;

  constructor(
    private readonly capacityBytes: number = DEFAULT_STDERR_CAPACITY_BYTES,
    private readonly lineCapBytes: number = DEFAULT_STDERR_LINE_CAP_BYTES,
  ) {}

  /**
   * Appends a chunk and returns the complete lines it finished. A partial line
   * stays buffered until the next chunk or {@link flush}.
   */
  push(chunk: string | Buffer): readonly string[] {
    this.pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const emitted: string[] = [];
    let match = LINE_BREAK.exec(this.pending);
    while (match !== null) {
      const line = this.pending.slice(0, match.index);
      this.pending = this.pending.slice(match.index + match[0].length);
      emitted.push(this.append(line));
      match = LINE_BREAK.exec(this.pending);
    }
    if (Buffer.byteLength(this.pending, "utf8") > this.lineCapBytes) {
      // A line that never ends must not grow without bound: keep its tail.
      const bounded = tailByBytes(this.pending, this.lineCapBytes);
      this.pending = "";
      emitted.push(this.append(bounded));
    }
    return emitted;
  }

  /** Emits a trailing partial line (call on stream end or teardown). */
  flush(): readonly string[] {
    if (this.pending.length === 0) return [];
    const line = this.pending;
    this.pending = "";
    return [this.append(line)];
  }

  /** The captured text, optionally only its last `maxBytes` bytes. */
  text(maxBytes?: number): string {
    this.flush();
    const joined = this.lines.join("\n");
    if (maxBytes === undefined || maxBytes <= 0) return joined;
    return tailByBytes(joined, maxBytes);
  }

  /** The last `maxLines` complete lines. */
  tail(maxLines = 50): readonly string[] {
    this.flush();
    if (maxLines <= 0) return [];
    return this.lines.slice(Math.max(0, this.lines.length - maxLines));
  }

  private append(raw: string): string {
    const line = truncateByBytes(raw, this.lineCapBytes);
    this.lines.push(line);
    this.bytes += Buffer.byteLength(line, "utf8") + 1;
    while (this.bytes > this.capacityBytes && this.lines.length > 1) {
      const dropped = this.lines.shift();
      if (dropped === undefined) break;
      this.bytes -= Buffer.byteLength(dropped, "utf8") + 1;
    }
    return line;
  }
}

function truncateByBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const marker = " [truncated]";
  const budget = Math.max(0, maxBytes - marker.length);
  // Cutting a UTF-8 buffer can split a multi-byte character; drop the
  // replacement characters that decoding the partial tail produces.
  const slice = Buffer.from(value, "utf8").subarray(0, budget).toString("utf8");
  return `${slice.replace(/\uFFFD+$/u, "")}${marker}`;
}

function tailByBytes(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maxBytes) return value;
  return buffer
    .subarray(buffer.length - maxBytes)
    .toString("utf8")
    .replace(/^\uFFFD+/u, "");
}
