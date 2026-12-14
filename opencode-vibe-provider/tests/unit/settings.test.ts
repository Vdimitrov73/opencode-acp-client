import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readSettingsFile, resolveOptions } from "../../src/settings.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-settings-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeSettings(body: string): string {
  const path = join(dir, "vibe-agent.json");
  writeFileSync(path, body);
  return path;
}

describe("readSettingsFile", () => {
  it("missing file is defaults and says nothing", () => {
    expect(readSettingsFile(join(dir, "nope.json"))).toEqual({ settings: {}, warnings: [] });
  });

  it("decodes valid entries and warns once per bad or unknown entry", () => {
    const path = writeSettings(
      JSON.stringify({
        concurrency: 3,
        thinking: "high",
        thinkingByModel: { "fake-model-a": "low", other: null },
        bogusKey: 1,
        idleTimeoutMinutes: "soon",
        allowPayg: "yes",
      }),
    );
    const { settings, warnings } = readSettingsFile(path);
    expect(settings.concurrency).toBe(3);
    expect(settings.thinking).toBe("high");
    expect(settings.thinkingByModel).toEqual({ "fake-model-a": "low", other: null });
    expect(settings.idleTimeoutMinutes).toBeUndefined();
    expect(settings.allowPayg).toBeUndefined();
    expect(warnings).toHaveLength(3);
    expect(warnings.join(" ")).toContain("bogusKey");
  });

  it("refuses a half-valid thinkingByModel whole", () => {
    const path = writeSettings(JSON.stringify({ thinkingByModel: { a: "low", b: 3 } }));
    const { settings, warnings } = readSettingsFile(path);
    expect(settings.thinkingByModel).toBeUndefined();
    expect(warnings[0]).toContain("refused whole");
  });

  it("unreadable and malformed files warn without throwing", () => {
    expect(readSettingsFile(writeSettings("{not json")).warnings[0]).toContain("not valid JSON");
    expect(readSettingsFile(writeSettings("[1,2]")).warnings[0]).toContain("JSON object");
  });
});

describe("resolveOptions", () => {
  it("file wins for shared keys; file-only plugin options are refused by name", () => {
    const { options, warnings } = resolveOptions(
      { concurrency: 5, thinking: "low", allowPayg: true, hostTools: ["subagent"] },
      { concurrency: 3, thinking: "high", allowPayg: false },
      "/cfg/vibe-agent.json",
    );
    expect(options.concurrency).toBe(3);
    expect(options.thinking).toBe("high");
    expect(options.allowPayg).toBe(false);
    expect(options.hostTools).toBeUndefined();
    expect(warnings).toHaveLength(3);
    expect(warnings.join(" ")).toContain("/cfg/vibe-agent.json");
  });

  it("defaults concurrency and maps idle minutes", () => {
    expect(resolveOptions({}, {}).options.concurrency).toBe(2);
    expect(
      resolveOptions({ idleTimeoutMinutes: 2 }, {}).options.idleTimeoutMs,
    ).toBe(120_000);
    expect(resolveOptions({ idleTimeoutMinutes: false }, {}).options.idleTimeoutMs).toBe(0);
  });

  it("passes promptIdleTimeoutMs through (file wins) and ignores invalid values", () => {
    expect(resolveOptions({ promptIdleTimeoutMs: 60_000 }, {}).options.promptIdleTimeoutMs).toBe(
      60_000,
    );
    expect(
      resolveOptions({ promptIdleTimeoutMs: 60_000 }, { promptIdleTimeoutMs: 900_000 }).options
        .promptIdleTimeoutMs,
    ).toBe(900_000);
    expect(resolveOptions({}, {}).options.promptIdleTimeoutMs).toBeUndefined();
    const invalid = resolveOptions({ promptIdleTimeoutMs: 0 }, {});
    expect(invalid.options.promptIdleTimeoutMs).toBeUndefined();
    expect(invalid.warnings.join(" ")).toContain("promptIdleTimeoutMs");
    const path = writeSettings(JSON.stringify({ promptIdleTimeoutMs: "soon" }));
    expect(readSettingsFile(path).settings.promptIdleTimeoutMs).toBeUndefined();
  });

  it("passes elicitationUnseenGraceMs through (file wins) and ignores invalid values", () => {
    expect(
      resolveOptions({ elicitationUnseenGraceMs: 8_000 }, {}).options.elicitationUnseenGraceMs,
    ).toBe(8_000);
    expect(
      resolveOptions({ elicitationUnseenGraceMs: 8_000 }, { elicitationUnseenGraceMs: 30_000 })
        .options.elicitationUnseenGraceMs,
    ).toBe(30_000);
    expect(resolveOptions({}, {}).options.elicitationUnseenGraceMs).toBeUndefined();
    const invalid = resolveOptions({ elicitationUnseenGraceMs: -1 }, {});
    expect(invalid.options.elicitationUnseenGraceMs).toBeUndefined();
    expect(invalid.warnings.join(" ")).toContain("elicitationUnseenGraceMs");
  });

  it("passes elicitationTransport through (file wins) and ignores invalid values", () => {
    expect(resolveOptions({ elicitationTransport: "plugin" }, {}).options.elicitationTransport).toBe(
      "plugin",
    );
    expect(
      resolveOptions(
        { elicitationTransport: "plugin" },
        { elicitationTransport: "loopback" },
      ).options.elicitationTransport,
    ).toBe("loopback");
    const invalid = resolveOptions({ elicitationTransport: "pigeon" }, {});
    expect(invalid.options.elicitationTransport).toBeUndefined();
    expect(invalid.warnings.join(" ")).toContain("elicitationTransport");
  });

  it("ignores a binary that is not an existing absolute file, with a warning", () => {
    const { options, warnings } = resolveOptions({ binary: "relative/vibe-acp" }, {});
    expect(options.binary).toBeUndefined();
    expect(warnings.join(" ")).toContain("binary");
  });
});
