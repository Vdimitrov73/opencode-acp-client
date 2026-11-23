/**
 * Secret-shaped value redaction (docs/architecture.md 7.9, 9.3).
 *
 * Redaction is the last line of defense: the app still never reads credential
 * files or the credential stores, but agent output, stderr and error messages
 * are untrusted text that may contain a token in passing. Every log record
 * passes through this redactor before serialization.
 *
 * The rules are deliberately deterministic and conservative:
 *   - `Bearer <token>` and `Authorization` headers;
 *   - `key=value` style API keys, tokens, secrets, passwords;
 *   - `sk-`-prefixed keys and long hex blobs;
 *   - literal values of sensitive-looking environment variables, held in
 *     memory only for the purpose of scrubbing them (never written anywhere).
 */

import type { Redactor } from "../core/logging.js";

export const REDACTED = "[redacted]";

/** Static patterns, exported for tests and for the Redactor contract. */
export const DEFAULT_REDACTION_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization)\b\s*[:=]\s*["']?[^\s"',;)}\]]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b[0-9a-fA-F]{32,}\b/g,
];

const SENSITIVE_ENV_KEY =
  /(?:^|[_-])(?:api[_-]?key|access[_-]?key|key|token|secret|password|passwd|credential)s?(?:$|[_-])/i;

/** Shortest env value worth scrubbing; avoids replacing "1" or "true" everywhere. */
const MIN_ENV_SECRET_LENGTH = 6;

export class SecretRedactor implements Redactor {
  readonly patterns: readonly RegExp[];
  private readonly envSecrets: readonly string[];

  constructor(
    env: Readonly<Record<string, string | undefined>> = process.env,
    patterns: readonly RegExp[] = DEFAULT_REDACTION_PATTERNS,
  ) {
    this.patterns = patterns;
    this.envSecrets = collectEnvSecrets(env);
  }

  redact(value: unknown): unknown {
    return this.redactValue(value, new WeakSet<object>());
  }

  private redactValue(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === "string") return this.redactString(value);
    if (value === null || typeof value !== "object") return value;
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => this.redactValue(item, seen));
    if (isPlainObject(value)) {
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        // An env-like field name ("password", "api_key", "MY_TOKEN") is enough
        // to redact the value: a field name is developer-authored, the value is
        // not worth reasoning about.
        output[key] = SENSITIVE_ENV_KEY.test(key) ? REDACTED : this.redactValue(entry, seen);
      }
      return output;
    }
    return value;
  }

  private redactString(value: string): string {
    let output = value;
    for (const pattern of this.patterns) {
      pattern.lastIndex = 0;
      output = output.replace(pattern, REDACTED);
    }
    for (const secret of this.envSecrets) {
      output = output.split(secret).join(REDACTED);
    }
    return output;
  }
}

function collectEnvSecrets(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const secrets = new Set<string>();
  for (const [key, rawValue] of Object.entries(env)) {
    if (!SENSITIVE_ENV_KEY.test(key)) continue;
    const value = rawValue?.trim() ?? "";
    if (value.length < MIN_ENV_SECRET_LENGTH) continue;
    if (value === REDACTED) continue;
    secrets.add(value);
  }
  // Longest first so a secret containing another secret is fully removed.
  return [...secrets].sort((left, right) => right.length - left.length);
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
