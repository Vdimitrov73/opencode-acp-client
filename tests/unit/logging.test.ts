/**
 * Unit tests for src/logging (T17).
 *
 * The security properties are the reason this suite exists: the logger writes
 * only to its log file (never stdout/stderr), every secret-shaped value is
 * redacted before serialization, and a decoy credential planted in the Vibe
 * home is never touched. Rotation and level filtering guard the diagnostics
 * sink against unbounded growth and noise.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigPaths } from "../../src/core/index.js";
import {
  DEFAULT_REDACTION_PATTERNS,
  FileLogger,
  NullLogger,
  REDACTED,
  SecretRedactor,
  createFileSink,
  createLogger,
  type LogSink,
} from "../../src/logging/index.js";
import {
  REDACTION_CACHE_MAX_ENTRIES,
  REDACTION_CACHE_MAX_LENGTH,
} from "../../src/logging/redact.js";

const TMP_ROOT = tmpdir();
mkdirSync(TMP_ROOT, { recursive: true });

const tempDirs: string[] = [];

function makeTempDir(): string {
  const directory = mkdtempSync(join(TMP_ROOT, "log-"));
  tempDirs.push(directory);
  return directory;
}

function configPathsFor(directory: string): ConfigPaths {
  return {
    configDir: directory,
    configFile: join(directory, "config.json"),
    logDir: join(directory, "logs"),
    cacheDir: join(directory, "cache"),
  };
}

function recordingSink(touched: string[], inner: LogSink = createFileSink()): LogSink {
  return {
    ensureDir: (directory) => {
      touched.push(directory);
      inner.ensureDir(directory);
    },
    append: (file, text) => {
      touched.push(file);
      inner.append(file, text);
    },
    size: (file) => {
      touched.push(file);
      return inner.size(file);
    },
    rotate: (file, rotated) => {
      touched.push(file);
      touched.push(rotated);
      inner.rotate(file, rotated);
    },
  };
}

afterEach(() => {
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true });
  tempDirs.length = 0;
});

describe("file logger", () => {
  it("writes to the log file only and never to stdout or stderr", async () => {
    const directory = makeTempDir();
    const configPaths = configPathsFor(directory);
    const touched: string[] = [];
    const logger = createLogger(
      { logLevel: "debug" },
      configPaths,
      { sink: recordingSink(touched), redactor: new SecretRedactor({}) },
    );
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((() => true) as typeof process.stdout.write);
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((() => true) as typeof process.stderr.write);
    try {
      logger.debug("debug line");
      logger.info("hello file only");
      logger.warn("warn line");
      logger.error("error line");
      await logger.flush();
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }

    expect(stdoutSpy).toHaveBeenCalledTimes(0);
    expect(stderrSpy).toHaveBeenCalledTimes(0);
    expect(logger.destination).toBe(join(configPaths.logDir, "app.log"));

    const content = readFileSync(logger.destination, "utf8");
    for (const expected of ["debug line", "hello file only", "warn line", "error line"]) {
      expect(content).toContain(expected);
    }
    const lines = content.trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z DEBUG /);

    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((path) => path.startsWith(configPaths.logDir))).toBe(true);
  });

  it("filters below the configured level", () => {
    const directory = makeTempDir();
    const logger = new FileLogger({
      destination: join(directory, "app.log"),
      level: "warn",
      redactor: new SecretRedactor({}),
    });
    logger.debug("suppressed debug");
    logger.info("suppressed info");
    logger.warn("kept warn");
    logger.error("kept error");

    const content = readFileSync(logger.destination, "utf8");
    expect(content).not.toContain("suppressed debug");
    expect(content).not.toContain("suppressed info");
    expect(content).toContain("kept warn");
    expect(content).toContain("kept error");
  });

  it("redacts tokens, key=value pairs, sk- keys, env values and sensitive fields", () => {
    const directory = makeTempDir();
    const logger = new FileLogger({
      destination: join(directory, "app.log"),
      level: "debug",
      redactor: new SecretRedactor({
        MY_API_KEY: "env-secret-value-123",
        UNRELATED_VAR: "keep-me",
      }),
    });

    logger.info("Authorization: Bearer abc123token");
    logger.info("api_key=plainsecretvalue");
    logger.info("sk-livekey1234567890");
    logger.info("env secret env-secret-value-123");
    logger.info("fields", {
      password: "hunter2pass",
      nested: { token: "tok_abc", note: "visible" },
    });
    logger.info("benign", { UNRELATED_VAR: "keep-me" });

    const content = readFileSync(logger.destination, "utf8");
    for (const secret of [
      "abc123token",
      "plainsecretvalue",
      "sk-livekey1234567890",
      "env-secret-value-123",
      "hunter2pass",
      "tok_abc",
    ]) {
      expect(content).not.toContain(secret);
    }
    expect(content).toContain("[redacted]");
    expect(content).toContain("visible");
    expect(content).toContain("keep-me");
  });

  it("redacts long hex blobs that look like derived keys", () => {
    const directory = makeTempDir();
    const logger = new FileLogger({
      destination: join(directory, "app.log"),
      redactor: new SecretRedactor({}),
    });
    const hexBlob = "a".repeat(40);
    logger.info(`derived ${hexBlob}`);
    const content = readFileSync(logger.destination, "utf8");
    expect(content).not.toContain(hexBlob);
    expect(content).toContain("[redacted]");
  });

  it("adds child bindings and keeps the same destination", () => {
    const directory = makeTempDir();
    const logger = new FileLogger({
      destination: join(directory, "app.log"),
      redactor: new SecretRedactor({}),
    });
    const child = logger.child({ session: "s1" });
    child.info("turn started", { turn: 2 });
    const content = readFileSync(logger.destination, "utf8");
    expect(content).toContain('"session":"s1"');
    expect(content).toContain('"turn":2');
  });

  it("rotates once app.log reaches the size cap", () => {
    const directory = makeTempDir();
    const logFile = join(directory, "app.log");
    const logger = new FileLogger({
      destination: logFile,
      level: "info",
      maxBytes: 240,
      redactor: new SecretRedactor({}),
    });
    const padding = "x".repeat(60);
    for (let index = 0; index < 5; index += 1) {
      logger.info(`message ${index} ${padding}`);
    }

    const rotated = `${logFile}.1`;
    expect(existsSync(rotated)).toBe(true);
    expect(readFileSync(rotated, "utf8")).toContain("message 0");
    expect(readFileSync(logFile, "utf8")).toContain("message 4");
    expect(statSync(logFile).size).toBeLessThanOrEqual(240 + 120);
    expect(readdirSync(directory).filter((name) => name.startsWith("app.log")).sort()).toEqual([
      "app.log",
      "app.log.1",
    ]);
  });

  it("uses the configured level from createLogger", () => {
    const directory = makeTempDir();
    const configPaths = configPathsFor(directory);
    const logger = createLogger({ logLevel: "error" }, configPaths, {
      redactor: new SecretRedactor({}),
    });
    logger.debug("suppressed");
    logger.error("kept");
    const content = readFileSync(join(configPaths.logDir, "app.log"), "utf8");
    expect(content).not.toContain("suppressed");
    expect(content).toContain("kept");
  });

  it("never touches a decoy credential in the Vibe home and never logs its value", () => {
    const home = makeTempDir();
    const vibeDir = join(home, ".vibe");
    mkdirSync(vibeDir, { recursive: true });
    const decoyValue = "sk-decoy-1234567890abcdef";
    // Decoy fixture data only: proves the logger never reads the Vibe env file.
    const decoyLine = `MISTRAL_API_KEY=${decoyValue}\n`; // audit-mandate:allow decoy credential fixture
    writeFileSync(join(vibeDir, ".env"), decoyLine, "utf8");

    const configPaths: ConfigPaths = {
      configDir: home,
      configFile: join(home, "config.json"),
      logDir: join(home, "logs"),
      cacheDir: join(home, "cache"),
    };
    const touched: string[] = [];
    const logger = createLogger({ logLevel: "debug" }, configPaths, {
      sink: recordingSink(touched),
      redactor: new SecretRedactor({}),
    });
    logger.info(`candidate credential ${decoyValue}`);

    const content = readFileSync(logger.destination, "utf8");
    expect(content).not.toContain(decoyValue);
    expect(content).toContain("[redacted]");
    expect(logger.destination.includes(".vibe")).toBe(false);
    expect(touched.every((path) => path.startsWith(configPaths.logDir))).toBe(true);
    expect(touched.some((path) => path.includes(".vibe"))).toBe(false);
  });

  it("provides a silent NullLogger", async () => {
    const directory = makeTempDir();
    const logger = new NullLogger();
    expect(logger.destination).toBe("");
    logger.debug("a");
    logger.info("b");
    logger.warn("c");
    logger.error("d");
    logger.child({ any: "thing" }).info("e");
    await expect(logger.flush()).resolves.toBeUndefined();
    expect(readdirSync(directory)).toEqual([]);
  });
});

/**
 * S1 cost control must not change what is redacted (plan
 * 20261206-plugin-perf-fixes). Failure modes covered: the alternation match gate
 * skipping a string that a sequential pass would have changed; the env-secret
 * short-circuit skipping a collected value; the memo cache returning a stale or
 * unbounded result.
 */
describe("SecretRedactor: combined scan, env short-circuit and bounded cache", () => {
  const ENV = {
    MY_API_KEY: "env-secret-value-123",
    OTHER_TOKEN: "second-env-secret-456",
  } as const;
  // Longest first, matching collectEnvSecrets.
  const ENV_SECRETS = Object.values(ENV).sort((left, right) => right.length - left.length);

  /** The previous four-pass sequential replace, with the same env secrets. */
  function sequential(value: string): string {
    let output = value;
    for (const pattern of DEFAULT_REDACTION_PATTERNS) {
      pattern.lastIndex = 0;
      output = output.replace(pattern, REDACTED);
    }
    for (const secret of ENV_SECRETS) output = output.split(secret).join(REDACTED);
    return output;
  }

  const CANARY_HEX = "0123456789abcdef0123456789abcdef";
  const CORPUS: readonly string[] = [
    "Authorization: Bearer abc123token",
    "authorization: bearer abc123token",
    "token=supersecretvalue",
    "api_key=plainsecretvalue",
    "api-key: plainsecretvalue",
    "access_key = 'quoted-secret-value'",
    'password="pw123456"',
    "passwd: hunter2value",
    "secret: mysecretvalue",
    "sk-livekey1234567890",
    "sk-testcanary1234567890abcdef",
    `derived ${CANARY_HEX}`,
    `cache ${"a".repeat(40)} hit`,
    "env secret env-secret-value-123 here",
    "second second-env-secret-456 here",
    "token: Bearer eyJhbGciOiJIUzI1NiJ9",
    "Bearer abc.def.ghi",
    "Bearer  abc/def+ghi=",
    "prefix Bearer abc123token suffix",
    "[redacted] already",
    "token=[redacted]",
    "no secrets at all in this line",
    "turn failed (code 3)",
    "msg token=supersecretvalue and Bearer abc123token",
    "path /tmp/sk-livekey1234567890/file.ts",
    "api_key=0123456789abcdef0123456789abcdef",
    "line1\nline2 token=x\nline3",
    "key=value",
  ];

  const SECRET_TOKENS: readonly string[] = [
    "abc123token",
    "eyJhbGciOiJIUzI1NiJ9",
    "supersecretvalue",
    "plainsecretvalue",
    "quoted-secret-value",
    "pw123456",
    "hunter2value",
    "mysecretvalue",
    "sk-livekey1234567890",
    "sk-testcanary1234567890abcdef",
    CANARY_HEX,
    "a".repeat(40),
    "env-secret-value-123",
    "second-env-secret-456",
    "abc.def.ghi",
    "abc/def+ghi=",
  ];

  it("matches the sequential per-pattern replace over the corpus", () => {
    const redactor = new SecretRedactor(ENV);
    for (const line of CORPUS) {
      expect(redactor.redact(line), line).toBe(sequential(line));
    }
  });

  it("still removes every secret shape from the corpus", () => {
    const redactor = new SecretRedactor(ENV);
    for (const line of CORPUS) {
      const clean = redactor.redact(line) as string;
      for (const token of SECRET_TOKENS) {
        if (!line.includes(token)) continue;
        expect(clean, `${token} leaked from ${line}`).not.toContain(token);
      }
    }
    const clean = redactor.redact(CORPUS.join("\n")) as string;
    expect(clean).toContain(REDACTED);
    expect(clean).toContain("no secrets at all in this line");
    expect(clean).toContain("turn failed (code 3)");
  });

  it("collects env secrets only from credential-shaped names", () => {
    expect(new SecretRedactor(ENV).envSecretCount).toBe(2);
    // Too short to be worth scrubbing, and an unrelated variable.
    expect(new SecretRedactor({ MY_TOKEN: "short", PLAIN_VAR: "keep-me-value" }).envSecretCount).toBe(
      0,
    );
  });

  it("skips the env-secret pass when nothing was collected", () => {
    const redactor = new SecretRedactor({});
    expect(redactor.envSecretCount).toBe(0);
    // A value that only an env rule could have removed survives: the pass is skipped.
    expect(redactor.redact("env-secret-value-123")).toBe("env-secret-value-123");
    expect(redactor.redact("token=supersecretvalue")).toBe(REDACTED);
  });

  it("returns identical output from the cache on a repeated short string", () => {
    const redactor = new SecretRedactor(ENV);
    const line = "token=supersecretvalue with env-secret-value-123";
    const first = redactor.redact(line) as string;
    const second = redactor.redact(line) as string;
    expect(second).toBe(first);
    expect(redactor.cacheSize).toBe(1);
    // A different string still takes the regular path.
    expect(redactor.redact("sk-livekey1234567890")).toBe(REDACTED);
    expect(redactor.cacheSize).toBe(2);
  });

  it("never caches a string longer than the cache length bound", () => {
    const redactor = new SecretRedactor({});
    const long = `x ${"y".repeat(REDACTION_CACHE_MAX_LENGTH)}`;
    expect(long.length).toBeGreaterThan(REDACTION_CACHE_MAX_LENGTH);
    expect(redactor.redact(long)).toBe(long);
    expect(redactor.cacheSize).toBe(0);
  });

  it("enforces the cache entry cap with oldest-first eviction", () => {
    const redactor = new SecretRedactor({});
    const first = "value-0";
    expect(redactor.redact(first)).toBe(first);
    for (let index = 1; index <= REDACTION_CACHE_MAX_ENTRIES + 20; index += 1) {
      redactor.redact(`value-${index}`);
      expect(redactor.cacheSize).toBeLessThanOrEqual(REDACTION_CACHE_MAX_ENTRIES);
    }
    expect(redactor.cacheSize).toBe(REDACTION_CACHE_MAX_ENTRIES);
    // "value-0" was evicted (oldest first); recomputing still redacts correctly.
    expect(redactor.redact("token=value-0")).toBe(REDACTED);
    expect(redactor.redact(first)).toBe(first);
  });
});
