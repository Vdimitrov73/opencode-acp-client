import { describe, expect, it } from "vitest";
import {
  THINKING_RANK,
  clampThinking,
  defaultThinking,
  resolveThinking,
  selectDefaultThinking,
  strongestThinking,
} from "../../src/thinking.js";

describe("thinking level helpers", () => {
  it("uses an exact advertised match without clamping", () => {
    expect(clampThinking("high", ["low", "high", "max"])).toEqual({
      level: "high",
      clamped: false,
    });
    expect(resolveThinking("high", ["low", "high", "max"])).toMatchObject({
      level: "high",
      clamped: false,
      reason: "exact",
    });
  });

  it("clamps upward before downward", () => {
    expect(clampThinking("medium", ["low", "high", "max"])).toEqual({
      level: "high",
      clamped: true,
    });
    expect(clampThinking("xhigh", ["low", "medium", "max"])).toEqual({
      level: "max",
      clamped: true,
    });
    expect(clampThinking("max", ["low", "high"])).toEqual({
      level: "high",
      clamped: true,
    });
    expect(clampThinking("low", ["medium", "high"])).toEqual({
      level: "medium",
      clamped: true,
    });
  });

  it("uses off only when advertised and otherwise omits it", () => {
    expect(resolveThinking("off", ["off", "high"])).toMatchObject({
      level: "off",
      clamped: false,
      reason: "off",
    });
    expect(resolveThinking("off", ["low", "high"])).toMatchObject({
      level: null,
      clamped: false,
      reason: "off-omitted",
    });
  });

  it("pins an unset default when known and clamps configured defaults", () => {
    expect(resolveThinking(undefined, ["low", "high"], "low")).toMatchObject({
      level: "low",
      clamped: false,
      reason: "default",
    });
    expect(resolveThinking(null, ["low", "high"])).toMatchObject({
      level: "high",
      clamped: false,
      reason: "default",
    });
    expect(selectDefaultThinking(["low", "high"], { configured: "medium" })).toBe(
      "high",
    );
    expect(
      selectDefaultThinking(["low", "high"], {
        configured: undefined,
        confirmed: "low",
      }),
    ).toBe("low");
    expect(selectDefaultThinking(["low", "high"], { configured: null })).toBeNull();
  });

  it("returns no level for empty advertised sets and does not guess unknown labels", () => {
    expect(resolveThinking("high", [])).toMatchObject({
      level: null,
      reason: "empty",
    });
    expect(resolveThinking(undefined, [])).toMatchObject({
      level: null,
      reason: "empty",
    });
    expect(resolveThinking(undefined, ["turbo"])).toMatchObject({
      level: null,
      reason: "unsupported",
    });
    expect(resolveThinking("turbo", ["low", "high"])).toMatchObject({
      level: null,
      reason: "unsupported",
    });
    // An exact match is valid even when the label is outside the canonical rank.
    expect(resolveThinking("turbo", ["turbo"])).toMatchObject({
      level: "turbo",
      reason: "exact",
    });
    expect(strongestThinking(["low", "turbo"])).toBe("low");
  });

  it("ranks levels by canonical order, not array order", () => {
    expect(THINKING_RANK[0]).toBe("off");
    expect(strongestThinking(["max", "low", "high"])).toBe("max");
    expect(defaultThinking(["high", "low"], "low")).toBe("low");
    expect(defaultThinking(["high", "low"])).toBe("high");
  });
});
