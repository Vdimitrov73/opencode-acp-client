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
 *
 * Cost control (plan 20261206-plugin-perf-fixes, S1): this runs on every
 * activity string. The default rules are combined into one alternation that is
 * used as a match gate: when it finds nothing, none of the four per-pattern
 * replaces can change the string, so they are skipped (one scan instead of
 * four). The gate is the union of the same pattern sources, so the output is
 * exactly what the per-pattern loop produced. The environment-secret pass is
 * skipped when nothing was collected and probes with `includes` before
 * allocating, and repeated short strings are memoized in a bounded cache. A
 * caller-supplied `patterns` array keeps the plain sequential path.
 */

import type { Redactor } from "../core/logging.js";

export const REDACTED = "[redacted]";

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const KEY_VALUE_PATTERN =
  /\b(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|authorization)\b\s*[:=]\s*["']?[^\s"',;)}\] ]+/gi;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}/g;
const LONG_HEX_PATTERN = /\b[0-9a-fA-F]{32,}\b/g;

/** Static patterns, exported for tests and for the Redactor contract. */
export const DEFAULT_REDACTION_PATTERNS: readonly RegExp[] = [
  BEARER_PATTERN,
  KEY_VALUE_PATTERN,
  SK_KEY_PATTERN,
  LONG_HEX_PATTERN,
];

/**
 * Union of the default pattern sources as one alternation, used only to decide
 * whether the sequential replaces can match at all. A false negative here would
 * skip redaction, so it is built from the exact same sources (no extra rules,
 * no simplification); the `identical output` test pins that.
 */
const DEFAULT_MATCH_GATE = new RegExp(
  DEFAULT_REDACTION_PATTERNS.map((pattern) => `(?:${pattern.source})`).join("|"),
  "i",
);

/** Explicit cache cap (AGENTS.md bounded-buffers rule). */
export const REDACTION_CACHE_MAX_ENTRIES = 512;
/** Longer strings are unique in practice; caching them would only churn. */
export const REDACTION_CACHE_MAX_LENGTH = 256;

const SENSITIVE_ENV_KEY =
  /(?:^|[_-])(?:api[_-]?key|access[_-]?key|key|token|secret|password|passwd|credential)s?(?:$|[_-])/i;

/** Shortest env value worth scrubbing; avoids replacing "1" or "true" everywhere. */
const MIN_ENV_SECRET_LENGTH = 6;

export class SecretRedactor implements Redactor {
  readonly patterns: readonly RegExp[];
  private readonly envSecrets: readonly string[];
  private readonly gate: RegExp | null;
  /** Insertion-ordered, bounded to REDACTION_CACHE_MAX_ENTRIES entries. */
  private readonly cache = new Map<string, string>();

  constructor(
    env: Readonly<Record<string, string | undefined>> = process.env,
    patterns: readonly RegExp[] = DEFAULT_REDACTION_PATTERNS,
  ) {
    this.patterns = patterns;
    this.envSecrets = collectEnvSecrets(env);
    this.gate = usesDefaultPatterns(patterns) ? DEFAULT_MATCH_GATE : null;
  }

  /** Retained cache entries (bounded); exposed so the cap is testable. */
  get cacheSize(): number {
    return this.cache.size;
  }

  /** Collected environment secrets, as a count only (values never leave). */
  get envSecretCount(): number {
    return this.envSecrets.length;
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
    const cached = this.cache.get(value);
    if (cached !== undefined) return cached;
    const output = this.applyPatterns(value);
    this.remember(value, output);
    return output;
  }

  private applyPatterns(value: string): string {
    const gate = this.gate;
    // A no-match gate proves every per-pattern replace below is a no-op.
    if (gate !== null && !gate.test(value)) return this.applyEnvSecrets(value);
    let output = value;
    for (const pattern of this.patterns) {
      pattern.lastIndex = 0;
      output = output.replace(pattern, REDACTED);
    }
    return this.applyEnvSecrets(output);
  }

  private applyEnvSecrets(value: string): string {
    const secrets = this.envSecrets;
    // Nothing collected means the split/join pass can only copy the string.
    if (secrets.length === 0) return value;
    let output = value;
    for (const secret of secrets) {
      // `includes` avoids a per-secret array allocation when it is absent.
      if (output.includes(secret)) output = output.split(secret).join(REDACTED);
    }
    return output;
  }

  private remember(value: string, output: string): void {
    if (value.length > REDACTION_CACHE_MAX_LENGTH) return;
    if (this.cache.size >= REDACTION_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(value, output);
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

/** True when `patterns` is the default set itself (not a copy of the rules). */
function usesDefaultPatterns(patterns: readonly RegExp[]): boolean {
  if (patterns.length !== DEFAULT_REDACTION_PATTERNS.length) return false;
  return DEFAULT_REDACTION_PATTERNS.every((pattern, index) => patterns[index] === pattern);
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
