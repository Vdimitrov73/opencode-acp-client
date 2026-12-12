import { describe, expect, it } from "vitest";
import {
  AppError,
  ConfigError,
  DEFAULT_APP_CONFIG,
  defaultAppConfig,
  parseAppConfig,
  toSessionId,
  toToolCallId,
} from "../../src/core/index.js";

describe("config defaults", () => {
  it("parses an empty object into the locked defaults", () => {
    expect(parseAppConfig({})).toEqual({
      exePath: "vibe-acp",
      extraArgs: [],
      permissionPolicy: "ask",
      logLevel: "info",
      startupTimeoutMs: 30_000,
      requestTimeoutMs: 120_000,
      promptIdleTimeoutMs: 300_000,
    });
  });

  it("returns an independent defaults object per call", () => {
    const first = defaultAppConfig();
    first.extraArgs.push("--leak");
    expect(defaultAppConfig().extraArgs).toEqual([]);
    expect(DEFAULT_APP_CONFIG.extraArgs).toEqual([]);
  });

  it("fails closed on unknown keys with a ConfigError carrying exit code 2", () => {
    let caught: unknown;
    try {
      parseAppConfig({ unknownKey: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as ConfigError).code).toBe("config");
    expect((caught as ConfigError).exitCode).toBe(2);
    expect((caught as ConfigError).detail).toContain("unknownKey");
  });

  it("rejects a log level outside the supported set", () => {
    expect(() => parseAppConfig({ logLevel: "verbose" })).toThrow(ConfigError);
  });

  it("rejects any permission policy other than ask", () => {
    expect(() => parseAppConfig({ permissionPolicy: "allow" })).toThrow(ConfigError);
  });
});

describe("branded ids", () => {
  it("round-trips agent-owned ids without rewriting their value", () => {
    expect(toSessionId("session-1")).toBe("session-1");
    expect(toToolCallId("tool-1")).toBe("tool-1");
  });
});
