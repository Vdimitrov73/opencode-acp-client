import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  opencodeConfigDir,
  providerCatalogCachePath,
  refreshProviderCatalogCache,
} from "../../src/cli/refresh.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-refresh-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("provider catalogue cache refresh", () => {
  it("resolves the provider cache path with the same config precedence", () => {
    const home = tempDir();
    expect(opencodeConfigDir({ OPENCODE_CONFIG_DIR: join(home, "explicit") }, home)).toBe(
      join(home, "explicit"),
    );
    expect(opencodeConfigDir({ XDG_CONFIG_HOME: join(home, "xdg") }, home)).toBe(
      join(home, "xdg", "opencode"),
    );
    expect(opencodeConfigDir({}, home)).toBe(join(home, ".config", "opencode"));
    expect(providerCatalogCachePath({}, home)).toBe(
      join(home, ".config", "opencode", "vibe-agent-catalog.json"),
    );
  });

  it("removes a stale cache file and reports the second refresh as already absent", () => {
    const home = tempDir();
    const configDir = join(home, "opencode");
    mkdirSync(configDir, { recursive: true });
    const cachePath = join(configDir, "vibe-agent-catalog.json");
    writeFileSync(cachePath, "{}", "utf8");

    const first = refreshProviderCatalogCache({
      env: { OPENCODE_CONFIG_DIR: configDir },
      home,
    });
    expect(first).toEqual({ cachePath, removed: true });
    expect(existsSync(cachePath)).toBe(false);

    const second = refreshProviderCatalogCache({
      env: { OPENCODE_CONFIG_DIR: configDir },
      home,
    });
    expect(second).toEqual({ cachePath, removed: false });
  });
});
