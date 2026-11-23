/** Public surface of the logging component (11). */

export {
  DEFAULT_REDACTION_PATTERNS,
  REDACTED,
  SecretRedactor,
} from "./redact.js";
export {
  DEFAULT_MAX_LOG_BYTES,
  FileLogger,
  LOG_FILE_NAME,
  NULL_LOGGER,
  NullLogger,
  createFileSink,
  createLogger,
  type CreateLoggerOptions,
  type FileLoggerOptions,
  type LogSink,
} from "./logger.js";
