#!/usr/bin/env node
/**
 * Standalone status command for a VIBE_ACP_DEBUG JSONL trace.
 * Reads only the caller-supplied file; never loads the provider or spawns ACP.
 */

import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatTraceSummary, summarizeTraceText } from "./trace-status.js";

const MAX_INPUT_BYTES = 8 * 1024 * 1024;

export interface TraceCliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const USAGE =
  "usage: vibe-provider-trace <trace-file>\n" +
  "       vibe-provider-trace --help\n";

export function runTraceCli(
  argv: readonly string[],
  io: TraceCliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(USAGE);
    return 0;
  }
  if (argv.length !== 1 || argv[0] === undefined || argv[0].length === 0) {
    io.stderr(USAGE);
    return 2;
  }
  let text: string;
  try {
    const path = argv[0];
    const size = statSync(path).size;
    if (size > MAX_INPUT_BYTES) {
      io.stderr("vibe-provider-trace: trace file exceeds the size limit\n");
      return 1;
    }
    text = readFileSync(path, "utf8");
  } catch {
    io.stderr("vibe-provider-trace: cannot read trace file\n");
    return 1;
  }
  io.stdout(formatTraceSummary(summarizeTraceText(text)));
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (invokedDirectly) {
  process.exitCode = runTraceCli(process.argv.slice(2));
}
