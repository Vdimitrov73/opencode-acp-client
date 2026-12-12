/**
 * File-only logger (docs/architecture.md 7.9, 9.2).
 *
 * The only sink is a file under ConfigPaths.logDir. The logger never holds a
 * reference to process.stdout/stderr or to fd 1, so nothing it does can corrupt
 * the ACP protocol stream or the terminal output. Every record is redacted before it
 * is serialized, and the file is capped with one-generation rotation
 * (`app.log` -> `app.log.1`) so diagnostics cannot grow without bound.
 *
 * Writes are synchronous on purpose: log volume is low, ordering matters in
 * crash paths, and a promise queue would lose records when the process dies.
 */

import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AppConfig, ConfigPaths } from "../core/config.js";
import type { LogLevel, Logger, Redactor } from "../core/logging.js";
import { SecretRedactor } from "./redact.js";

/** Rotation threshold: one generation, 1 MB, matching task T17. */
export const DEFAULT_MAX_LOG_BYTES = 1024 * 1024;

export const LOG_FILE_NAME = "app.log";

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** Injectable file operations; tests wrap this to record every path touched. */
export interface LogSink {
  ensureDir(directory: string): void;
  append(file: string, text: string): void;
  size(file: string): number;
  rotate(file: string, rotated: string): void;
}

export function createFileSink(): LogSink {
  return {
    ensureDir(directory) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    },
    append(file, text) {
      appendFileSync(file, text, { encoding: "utf8", mode: 0o600 });
    },
    size(file) {
      try {
        return statSync(file).size;
      } catch {
        return 0;
      }
    },
    rotate(file, rotated) {
      try {
        renameSync(file, rotated);
      } catch {
        // Windows refuses to replace an existing target through renameSync in
        // some Node versions; drop the old generation and retry once.
        try {
          unlinkSync(rotated);
        } catch {
          // Nothing to replace.
        }
        renameSync(file, rotated);
      }
    },
  };
}

export interface FileLoggerOptions {
  /** Absolute log file path. */
  readonly destination: string;
  readonly level?: LogLevel;
  readonly maxBytes?: number;
  readonly redactor?: Redactor;
  readonly bindings?: Readonly<Record<string, unknown>>;
  readonly sink?: LogSink;
  readonly now?: () => Date;
}

export class FileLogger implements Logger {
  readonly destination: string;
  private readonly level: LogLevel;
  private readonly maxBytes: number;
  private readonly redactor: Redactor;
  private readonly bindings: Readonly<Record<string, unknown>>;
  private readonly sink: LogSink;
  private readonly now: () => Date;

  constructor(options: FileLoggerOptions) {
    this.destination = resolve(options.destination);
    this.level = options.level ?? "info";
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.redactor = options.redactor ?? new SecretRedactor();
    this.bindings = options.bindings ?? {};
    this.sink = options.sink ?? createFileSink();
    this.now = options.now ?? (() => new Date());
    this.sink.ensureDir(dirname(this.destination));
  }

  debug(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.write("error", message, fields);
  }

  child(bindings: Readonly<Record<string, unknown>>): Logger {
    return new FileLogger({
      destination: this.destination,
      level: this.level,
      maxBytes: this.maxBytes,
      redactor: this.redactor,
      bindings: { ...this.bindings, ...bindings },
      sink: this.sink,
      now: this.now,
    });
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  private write(
    level: LogLevel,
    message: string,
    fields?: Readonly<Record<string, unknown>>,
  ): void {
    if (LEVEL_RANK[level] < LEVEL_RANK[this.level]) return;
    const merged = fields === undefined ? this.bindings : { ...this.bindings, ...fields };
    const parts = [
      this.now().toISOString(),
      level.toUpperCase(),
      String(this.redactor.redact(message)),
    ];
    if (Object.keys(merged).length > 0) {
      parts.push(serializeFields(this.redactor.redact(merged)));
    }
    this.rotateIfNeeded();
    this.sink.append(this.destination, `${parts.join(" ")}\n`);
  }

  private rotateIfNeeded(): void {
    if (this.maxBytes <= 0) return;
    if (this.sink.size(this.destination) < this.maxBytes) return;
    this.sink.rotate(this.destination, `${this.destination}.1`);
  }
}

/** Sink-free logger for --help, tests and paths where logging is disabled. */
export class NullLogger implements Logger {
  readonly destination = "";

  debug(_message?: string, _fields?: Readonly<Record<string, unknown>>): void {}
  info(_message?: string, _fields?: Readonly<Record<string, unknown>>): void {}
  warn(_message?: string, _fields?: Readonly<Record<string, unknown>>): void {}
  error(_message?: string, _fields?: Readonly<Record<string, unknown>>): void {}
  child(_bindings?: Readonly<Record<string, unknown>>): Logger {
    return this;
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}

export const NULL_LOGGER: Logger = new NullLogger();

export interface CreateLoggerOptions {
  readonly level?: LogLevel;
  readonly maxBytes?: number;
  readonly redactor?: Redactor;
  readonly sink?: LogSink;
  readonly now?: () => Date;
  readonly fileName?: string;
}

/**
 * Wires the file logger from the loaded config. The CLI builds ConfigPaths
 * first (src/config/paths) and passes both, which keeps src/logging free of a
 * dependency on src/config.
 */
export function createLogger(
  config: Pick<AppConfig, "logLevel">,
  paths: ConfigPaths,
  options: CreateLoggerOptions = {},
): Logger {
  return new FileLogger({
    destination: join(paths.logDir, options.fileName ?? LOG_FILE_NAME),
    level: options.level ?? config.logLevel,
    maxBytes: options.maxBytes,
    redactor: options.redactor,
    sink: options.sink,
    now: options.now,
  });
}

function serializeFields(fields: unknown): string {
  try {
    return JSON.stringify(fields);
  } catch {
    return JSON.stringify(String(fields));
  }
}
