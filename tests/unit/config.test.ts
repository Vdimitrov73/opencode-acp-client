/**
 * Unit tests for src/config (T17).
 *
 * Two properties are the point of this suite: the config tree can never be the
 * Vibe home directory, and loading config touches exactly one path - our own
 * config.json. The second is proven with a recording ConfigFs and a planted
 * decoy env file under a temp HOME.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_APP_CONFIG, parseAppConfig } from "../../src/core/index.js";
import {
  ConfigManager,
  createNodeConfigFs,
  getConfig,
  loadConfig,
  resetConfigCache,
  resolveConfigPaths,
  saveConfig,
  type ConfigFs,
} from "../../src/config/index.js";

const TMP_ROOT = tmpdir();
mkdirSync(TMP_ROOT, { recursive: true });

const tempDirs: string[] = [];

function makeTempHome(): string {
  const directory = mkdtempSync(join(TMP_ROOT, "cfg-"));
  tempDirs.push(directory);
  return directory;
}

function recordingFs(openedPaths: string[]): ConfigFs {
  const real = createNodeConfigFs();
  return {
    ...real,
    readFile: (path, encoding) => {
      openedPaths.push(path);
      return real.readFile(path, encoding);
    },
  };
}

afterEach(() => {
  resetConfigCache();
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true });
  tempDirs.length = 0;
});

describe("config paths", () => {
  it("resolves per-platform directories outside the Vibe home", () => {
    const home = makeTempHome();

    const linux = resolveConfigPaths({ env: { HOME: home }, platform: "linux" });
    expect(linux.configDir).toBe(join(home, ".config", "opencode-acp-client"));
    expect(linux.logDir).toBe(join(linux.configDir, "logs"));
    expect(linux.cacheDir).toBe(join(home, ".cache", "opencode-acp-client"));
    expect(linux.configFile).toBe(join(linux.configDir, "config.json"));

    const xdg = resolveConfigPaths({
      env: { HOME: home, XDG_CONFIG_HOME: join(home, "xdg-config") },
      platform: "linux",
    });
    expect(xdg.configDir).toBe(join(home, "xdg-config", "opencode-acp-client"));

    const mac = resolveConfigPaths({ env: { HOME: home }, platform: "darwin" });
    expect(mac.configDir).toBe(join(home, "Library", "Application Support", "opencode-acp-client"));

    const win = resolveConfigPaths({
      env: { USERPROFILE: "C:\\Users\\tester" },
      platform: "win32",
    });
    expect(win.configDir).toBe("C:\\Users\\tester\\AppData\\Roaming\\opencode-acp-client");
    expect(win.logDir).toBe(`${win.configDir}\\logs`);

    const appData = resolveConfigPaths({
      env: { USERPROFILE: "C:\\Users\\tester", APPDATA: "D:\\State" },
      platform: "win32",
    });
    expect(appData.configDir).toBe("D:\\State\\opencode-acp-client");

    for (const paths of [linux, xdg, mac, win, appData]) {
      expect(paths.configDir.includes(".vibe")).toBe(false);
      expect(paths.logDir.includes(".vibe")).toBe(false);
    }
  });

  it("honours the env override and rejects a relative one", () => {
    const home = makeTempHome();
    const override = join(home, "portable-config");
    const paths = resolveConfigPaths({
      env: { HOME: home, OPENCODE_ACP_CLIENT_CONFIG_DIR: override },
      platform: "linux",
    });
    expect(paths.configDir).toBe(override);
    expect(paths.configFile).toBe(join(override, "config.json"));
    expect(paths.logDir).toBe(join(override, "logs"));

    expect(() =>
      resolveConfigPaths({
        env: { HOME: home, OPENCODE_ACP_CLIENT_CONFIG_DIR: "relative/config" },
        platform: "linux",
      }),
    ).toThrow(ConfigError);
  });

  it("refuses an override inside the Vibe home", () => {
    const home = makeTempHome();
    let caught: unknown;
    try {
      resolveConfigPaths({
        env: { HOME: home, OPENCODE_ACP_CLIENT_CONFIG_DIR: join(home, ".vibe", "acp-config") },
        platform: "linux",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).exitCode).toBe(2);
  });
});

describe("config manager", () => {
  it("accepts and drops legacy tuiMode/theme keys (TUI removed, R19)", async () => {
    const home = makeTempHome();
    const env = { HOME: home };
    const paths = resolveConfigPaths({ env, platform: "linux" });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      paths.configFile,
      JSON.stringify({ tuiMode: "ink", theme: "dark", logLevel: "warn" }),
      "utf8",
    );

    const manager = new ConfigManager({ env, platform: "linux" });
    const loaded = await manager.load();
    expect(loaded.logLevel).toBe("warn");
    expect("tuiMode" in loaded).toBe(false);
    expect("theme" in loaded).toBe(false);
  });

  it("returns the documented defaults when no config file exists", async () => {
    const home = makeTempHome();
    const config = await loadConfig({ env: { HOME: home }, platform: "linux" });
    expect(config).toEqual(DEFAULT_APP_CONFIG);
    expect(config.exePath).toBe("vibe-acp");
    expect(config.extraArgs).toEqual([]);
    expect(config.permissionPolicy).toBe("ask");
    expect(config.logLevel).toBe("info");
    expect(getConfig()).toEqual(config);
  });

  it("round-trips save and load, including the optional project dir", async () => {
    const home = makeTempHome();
    const env = { HOME: home };
    const custom = {
      ...parseAppConfig({
        exePath: "/opt/vibe/bin/vibe-acp",
        extraArgs: ["--verbose", "--no-color"],
        logLevel: "debug",
        startupTimeoutMs: 5_000,
        requestTimeoutMs: 10_000,
        promptIdleTimeoutMs: 60_000,
      }),
      projectDir: join(home, "project"),
    };

    await saveConfig(custom, { env, platform: "linux" });
    const paths = resolveConfigPaths({ env, platform: "linux" });
    expect(existsSync(paths.configFile)).toBe(true);
    const onDisk = JSON.parse(readFileSync(paths.configFile, "utf8")) as Record<string, unknown>;
    expect(onDisk.exePath).toBe("/opt/vibe/bin/vibe-acp");
    expect(onDisk.projectDir).toBe(join(home, "project"));
    if (process.platform !== "win32") {
      expect(statSync(paths.configFile).mode & 0o777).toBe(0o600);
    }

    const loaded = await loadConfig({ env, platform: "linux" });
    expect(loaded).toEqual(custom);
    expect(getConfig()).toEqual(custom);
  });

  it("fails closed on an unknown key with ConfigError exit code 2", async () => {
    const home = makeTempHome();
    const env = { HOME: home };
    const paths = resolveConfigPaths({ env, platform: "linux" });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(paths.configFile, JSON.stringify({ logLevel: "debug", surprise: true }), "utf8");

    let caught: unknown;
    try {
      await loadConfig({ env, platform: "linux" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).code).toBe("config");
    expect((caught as ConfigError).exitCode).toBe(2);
    expect((caught as ConfigError).detail).toContain("surprise");
  });

  it("rejects invalid values and unsafe permission defaults", async () => {
    const home = makeTempHome();
    const env = { HOME: home };
    const paths = resolveConfigPaths({ env, platform: "linux" });
    mkdirSync(paths.configDir, { recursive: true });

    writeFileSync(paths.configFile, JSON.stringify({ logLevel: "verbose" }), "utf8");
    await expect(loadConfig({ env, platform: "linux" })).rejects.toThrow(ConfigError);

    writeFileSync(paths.configFile, JSON.stringify({ exePath: "   " }), "utf8");
    await expect(loadConfig({ env, platform: "linux" })).rejects.toThrow(ConfigError);

    writeFileSync(paths.configFile, JSON.stringify({ extraArgs: [1, 2] }), "utf8");
    await expect(loadConfig({ env, platform: "linux" })).rejects.toThrow(ConfigError);

    writeFileSync(paths.configFile, JSON.stringify({ permissionPolicy: "allow" }), "utf8");
    await expect(loadConfig({ env, platform: "linux" })).rejects.toThrow(ConfigError);
  });

  it("treats an empty file as defaults and malformed JSON as a ConfigError", async () => {
    const home = makeTempHome();
    const env = { HOME: home };
    const paths = resolveConfigPaths({ env, platform: "linux" });
    mkdirSync(paths.configDir, { recursive: true });

    writeFileSync(paths.configFile, "  \n", "utf8");
    await expect(loadConfig({ env, platform: "linux" })).resolves.toEqual(DEFAULT_APP_CONFIG);

    writeFileSync(paths.configFile, "{ not json", "utf8");
    await expect(loadConfig({ env, platform: "linux" })).rejects.toThrow(ConfigError);

    writeFileSync(paths.configFile, "[]", "utf8");
    await expect(loadConfig({ env, platform: "linux" })).rejects.toThrow(ConfigError);
  });

  it("never opens a decoy env file in the Vibe home", async () => {
    const home = makeTempHome();
    const env = { HOME: home };
    const vibeDir = join(home, ".vibe");
    mkdirSync(vibeDir, { recursive: true });
    // The decoy below is fixture data only: it proves the app never reads the Vibe env file.
    writeFileSync(join(vibeDir, ".env"), "MISTRAL_API_KEY=sk-decoy-0123456789abcdef\n", "utf8"); // audit-mandate:allow decoy credential fixture

    const openedPaths: string[] = [];
    await loadConfig({ env, platform: "linux", fs: recordingFs(openedPaths) });

    const expectedConfigFile = join(home, ".config", "opencode-acp-client", "config.json");
    expect(openedPaths.length).toBeGreaterThan(0);
    expect(openedPaths.every((path) => path === expectedConfigFile)).toBe(true);
    expect(openedPaths.some((path) => path.includes(".vibe"))).toBe(false);
  });

  it("records where each setting came from", async () => {
    const home = makeTempHome();
    const env = { HOME: home };
    const paths = resolveConfigPaths({ env, platform: "linux" });
    mkdirSync(paths.configDir, { recursive: true });
    writeFileSync(
      paths.configFile,
      JSON.stringify({ exePath: "/opt/vibe/bin/vibe-acp" }),
      "utf8",
    );

    const manager = new ConfigManager({ env, platform: "linux" });
    const loaded = await manager.load({ logLevel: "debug" });
    expect(loaded.exePath).toBe("/opt/vibe/bin/vibe-acp");
    expect(loaded.logLevel).toBe("debug");
    expect(manager.origins.exePath).toBe("file");
    expect(manager.origins.logLevel).toBe("cli");
  });
});
