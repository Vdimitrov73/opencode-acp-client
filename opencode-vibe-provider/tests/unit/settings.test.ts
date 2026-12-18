import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_STARTUP_TIMEOUT_MS,
  readSettingsFile,
  resolveOptions,
  settingsPath,
} from "../../src/settings.js";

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

  it("validates the v0.4.0 keys and ignores bad types with one warning each", () => {
    const path = writeSettings(
      JSON.stringify({
        bridgeBinary: "/opt/node/bin/node",
        hostTools: ["question"],
        prestart: true,
        idleTimeout: 7,
        allowPayg: false,
        thinking: null,
      }),
    );
    const { settings, warnings } = readSettingsFile(path);
    expect(warnings).toEqual([]);
    expect(settings).toMatchObject({
      bridgeBinary: "/opt/node/bin/node",
      hostTools: ["question"],
      prestart: true,
      idleTimeout: 7,
      allowPayg: false,
      thinking: null,
    });

    const badPath = writeSettings(
      JSON.stringify({
        bridgeBinary: 3,
        hostTools: ["ok", 4],
        prestart: "yes",
        idleTimeout: "later",
        startupTimeoutMs: 0,
      }),
    );
    const bad = readSettingsFile(badPath);
    expect(bad.settings).toEqual({});
    expect(bad.warnings).toHaveLength(5);
    expect(bad.warnings.join(" ")).toContain("bridgeBinary");
    expect(bad.warnings.join(" ")).toContain("hostTools");
    expect(bad.warnings.join(" ")).toContain("prestart");
    expect(bad.warnings.join(" ")).toContain("idleTimeout");
    expect(bad.warnings.join(" ")).toContain("startupTimeoutMs");
  });

  it("defaults startupTimeoutMs to 45 s and accepts a positive value from file or plugin options", () => {
    expect(DEFAULT_STARTUP_TIMEOUT_MS).toBe(45_000);
    expect(resolveOptions({}, {}).options.startupTimeoutMs).toBe(45_000);
    const path = writeSettings(JSON.stringify({ startupTimeoutMs: 900 }));
    expect(readSettingsFile(path).settings.startupTimeoutMs).toBe(900);
    const resolved = resolveOptions({ startupTimeoutMs: 1200 }, {});
    expect(resolved.warnings).toEqual([]);
    expect(resolved.options.startupTimeoutMs).toBe(1200);
    const fileWins = resolveOptions(
      { startupTimeoutMs: 1200 },
      { startupTimeoutMs: 700 },
      "/cfg/vibe-agent.json",
    );
    expect(fileWins.options.startupTimeoutMs).toBe(700);
  });
});

describe("settingsPath", () => {
  it("uses OPENCODE_CONFIG_DIR, else XDG_CONFIG_HOME/opencode, else ~/.config/opencode", () => {
    expect(settingsPath({ OPENCODE_CONFIG_DIR: join(dir, "explicit") }, "/home/u")).toBe(
      join(dir, "explicit", "vibe-agent.json"),
    );
    expect(settingsPath({ XDG_CONFIG_HOME: join(dir, "xdg") }, "/home/u")).toBe(
      join(dir, "xdg", "opencode", "vibe-agent.json"),
    );
    expect(settingsPath({}, "/home/u")).toBe(
      join("/home/u", ".config", "opencode", "vibe-agent.json"),
    );
  });
});

describe("resolveOptions", () => {
  it("file wins for shared keys; file-only plugin options are refused by name", () => {
    const { options, warnings } = resolveOptions(
      {
        concurrency: 5,
        thinking: "low",
        allowPayg: true,
        thinkingByModel: { "fake-model-a": "low" },
        hostTools: ["question"],
      },
      { concurrency: 3, thinking: "high", allowPayg: false },
      "/cfg/vibe-agent.json",
    );
    expect(options.concurrency).toBe(3);
    expect(options.thinking).toBe("high");
    expect(options.allowPayg).toBe(false);
    expect(options.thinkingByModel).toBeUndefined();
    expect(options.hostTools).toBeUndefined();
    expect(warnings).toHaveLength(4);
    expect(warnings.join(" ")).toContain("/cfg/vibe-agent.json");
    expect(warnings.join(" ")).toContain("vibe-agent.json");
    expect(warnings.join(" ")).toContain("hostTools");
  });

  it("accepts binary, args, bridgeBinary, prestart and idleTimeout from either source; file wins", () => {
    const binary = join(dir, "vibe-acp");
    writeFileSync(binary, "");
    const fromPlugin = resolveOptions(
      {
        binary,
        args: ["--plugin"],
        bridgeBinary: "/plugin/node",
        prestart: false,
        idleTimeout: 4,
      },
      {},
    );
    expect(fromPlugin.warnings).toEqual([]);
    expect(fromPlugin.options).toMatchObject({
      binary,
      args: ["--plugin"],
      bridgeBinary: "/plugin/node",
      prestart: false,
      idleTimeout: 4,
      idleTimeoutMs: 240_000,
    });

    const fromFile = resolveOptions(
      {
        binary: "/missing/ignored",
        args: ["--plugin"],
        bridgeBinary: "/plugin/node",
        prestart: true,
        idleTimeout: 9,
      },
      {
        binary,
        args: ["--file"],
        bridgeBinary: "/file/node",
        hostTools: ["file-tool"],
        prestart: false,
        idleTimeout: 2,
      },
      "/cfg/vibe-agent.json",
    );
    expect(fromFile.warnings).toEqual([]);
    expect(fromFile.options).toMatchObject({
      binary,
      args: ["--file"],
      bridgeBinary: "/file/node",
      hostTools: ["file-tool"],
      prestart: false,
      idleTimeout: 2,
      idleTimeoutMs: 120_000,
    });
  });

  it("refuses hostTools in plugin options and accepts it only from vibe-agent.json", () => {
    const fromPlugin = resolveOptions({ hostTools: ["question"] }, {});
    expect(fromPlugin.options.hostTools).toBeUndefined();
    expect(fromPlugin.warnings).toHaveLength(1);
    expect(fromPlugin.warnings[0]).toContain("hostTools");
    expect(fromPlugin.warnings[0]).toContain("vibe-agent.json");

    const fromFile = resolveOptions(
      { hostTools: ["plugin-tool"] },
      { hostTools: ["file-tool"] },
      "/cfg/vibe-agent.json",
    );
    expect(fromFile.options.hostTools).toEqual(["file-tool"]);
    expect(fromFile.warnings).toHaveLength(1);
    expect(fromFile.warnings[0]).toContain("hostTools");
  });

  it("defaults concurrency, prestart true and idleTimeout 5 minutes, and maps disable values", () => {
    const defaults = resolveOptions({}, {}).options;
    expect(defaults.concurrency).toBe(2);
    expect(defaults.prestart).toBe(true);
    expect(defaults.idleTimeout).toBe(5);
    expect(defaults.idleTimeoutMs).toBe(300_000);
    expect(
      resolveOptions({ idleTimeoutMinutes: 2 }, {}).options.idleTimeoutMs,
    ).toBe(120_000);
    expect(resolveOptions({ idleTimeoutMinutes: false }, {}).options.idleTimeoutMs).toBe(0);
    expect(resolveOptions({ idleTimeout: 0 }, {}).options.idleTimeoutMs).toBe(0);
    expect(resolveOptions({ idleTimeout: false }, {}).options.idleTimeoutMs).toBe(0);
    expect(resolveOptions({ prestart: false }, {}).options.prestart).toBe(false);
    expect(resolveOptions({}, { prestart: false, idleTimeout: false }).options).toMatchObject({
      prestart: false,
      idleTimeout: false,
      idleTimeoutMs: 0,
    });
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
