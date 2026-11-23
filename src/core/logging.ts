/**
 * Logging and redaction types (docs/architecture.md 7.9).
 *
 * The only sink is a file under ConfigPaths.logDir. A Logger never holds a
 * reference to stdout/fd 1, and every record passes through Redactor.
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Logger {
  debug(message: string, fields?: Readonly<Record<string, unknown>>): void;
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
  child(bindings: Readonly<Record<string, unknown>>): Logger;
  flush(): Promise<void>;
  /** Absolute path of the log file the logger writes to. */
  readonly destination: string;
}

export interface Redactor {
  redact(value: unknown): unknown;
  readonly patterns: readonly RegExp[];
}
