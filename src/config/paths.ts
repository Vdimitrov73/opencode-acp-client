/**
 * Platform config/cache/log directory resolution (docs/architecture.md 7.8).
 *
 * Pure function of the supplied environment and platform: no filesystem
 * access, so it can be called before any I/O happens and unit tested against
 * temp HOME values. The directories are always ours and never live inside the
 * Vibe home directory, which this program never reads (docs/architecture.md
 * 9.3). The guard below fails closed if an override points into it.
 */

import { posix, win32, type PlatformPath } from "node:path";
import type { ConfigPaths } from "../core/config.js";
import { ConfigError } from "../core/errors.js";
import type { Platform } from "../core/process.js";

/** Override for the whole config tree; primarily for tests and portable installs. */
export const CONFIG_DIR_ENV = "OPENCODE_ACP_CLIENT_CONFIG_DIR";

/** Directory name under the platform base directory. */
export const APP_DIR_NAME = "opencode-acp-client";

export interface ConfigPathOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: Platform;
}

const LEGACY_PLATFORM_MAP: Readonly<Record<string, Platform>> = {
  win32: "win32",
  darwin: "darwin",
  linux: "linux",
};

/** Maps Node's platform value onto the three platforms the app supports. */
export function currentPlatform(): Platform {
  return LEGACY_PLATFORM_MAP[process.platform] ?? "linux";
}

/**
 * Resolves config, log and cache directories. Precedence:
 *   1. OPENCODE_ACP_CLIENT_CONFIG_DIR (absolute only)
 *   2. per-platform config base + APP_DIR_NAME
 *
 * Logs always live under the config directory (task T17), so a single override
 * relocates the whole tree and the isolation tests stay honest.
 */
export function resolveConfigPaths(options: ConfigPathOptions = {}): ConfigPaths {
  const env = options.env ?? process.env;
  const platform = options.platform ?? currentPlatform();
  const paths = pathModule(platform);
  const home = requiredHome(env, platform);

  const override = env[CONFIG_DIR_ENV]?.trim() ?? "";
  if (override.length > 0) {
    if (!paths.isAbsolute(override)) {
      throw new ConfigError(`${CONFIG_DIR_ENV} must be an absolute path`, {
        detail: override,
      });
    }
    const configDir = paths.resolve(override);
    assertOutsideVibeHome(configDir, home, paths, platform);
    return {
      configDir,
      configFile: paths.join(configDir, "config.json"),
      logDir: paths.join(configDir, "logs"),
      cacheDir: paths.join(configDir, "cache"),
    };
  }

  const base = platformBaseDirs(env, home, paths, platform);
  const configDir = paths.join(base.config, APP_DIR_NAME);
  const cacheDir = paths.join(base.cache, APP_DIR_NAME);
  assertOutsideVibeHome(configDir, home, paths, platform);
  return {
    configDir,
    configFile: paths.join(configDir, "config.json"),
    logDir: paths.join(configDir, "logs"),
    cacheDir,
  };
}

interface BaseDirs {
  readonly config: string;
  readonly cache: string;
}

function platformBaseDirs(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  paths: PlatformPath,
  platform: Platform,
): BaseDirs {
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    const localAppData = env.LOCALAPPDATA?.trim();
    return {
      config: isAbsoluteIn(paths, appData) ? appData : paths.join(home, "AppData", "Roaming"),
      cache: isAbsoluteIn(paths, localAppData) ? localAppData : paths.join(home, "AppData", "Local"),
    };
  }
  if (platform === "darwin") {
    return {
      config: paths.join(home, "Library", "Application Support"),
      cache: paths.join(home, "Library", "Caches"),
    };
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  return {
    config: isAbsoluteIn(paths, xdgConfig) ? xdgConfig : paths.join(home, ".config"),
    cache: isAbsoluteIn(paths, xdgCache) ? xdgCache : paths.join(home, ".cache"),
  };
}

function pathModule(platform: Platform): PlatformPath {
  return platform === "win32" ? win32 : posix;
}

function isAbsoluteIn(paths: PlatformPath, candidate: string | undefined): candidate is string {
  return candidate !== undefined && candidate.length > 0 && paths.isAbsolute(candidate);
}

function requiredHome(
  env: Readonly<Record<string, string | undefined>>,
  platform: Platform,
): string {
  if (platform === "win32") {
    const profile = env.USERPROFILE?.trim();
    if (profile !== undefined && profile.length > 0) return profile;
    const drive = env.HOMEDRIVE?.trim() ?? "";
    const directory = env.HOMEPATH?.trim() ?? "";
    if (drive.length > 0 && directory.length > 0) return drive + directory;
    throw new ConfigError("cannot resolve the home directory: USERPROFILE is not set");
  }
  const home = env.HOME?.trim();
  if (home === undefined || home.length === 0) {
    throw new ConfigError("cannot resolve the home directory: HOME is not set");
  }
  return home;
}

/**
 * Refuses any directory inside `<home>/.vibe`. The credential-isolation
 * boundary (docs/architecture.md 9.3) is enforced here as a hard error rather
 * than a silent fallback, so a misconfigured override cannot point the config
 * or log tree at Vibe's own directory.
 */
function assertOutsideVibeHome(
  candidate: string,
  home: string,
  paths: PlatformPath,
  platform: Platform,
): void {
  const normalized = paths.resolve(candidate);
  const vibeHome = paths.resolve(home, ".vibe");
  const comparableDir = platform === "win32" ? normalized.toLowerCase() : normalized;
  const comparableVibe = platform === "win32" ? vibeHome.toLowerCase() : vibeHome;
  if (comparableDir === comparableVibe || comparableDir.startsWith(comparableVibe + paths.sep)) {
    throw new ConfigError("config directory must not be inside the Vibe home directory", {
      detail: normalized,
    });
  }
}
