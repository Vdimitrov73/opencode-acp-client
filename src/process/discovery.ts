/**
 * vibe-acp executable discovery (docs/architecture.md 7.1, 4.1 step 2).
 *
 * Resolution order: an explicitly configured path (absolute or relative to the
 * caller's cwd), then the `vibe-acp` entry on PATH, then the known per-platform
 * install locations used by the official installer. Nothing here hardcodes a
 * single OS: candidate lists and path separators come from the platform.
 */

import { access, constants } from "node:fs/promises";
import { posix, win32, type PlatformPath } from "node:path";
import { NotInstalledError } from "../core/errors.js";
import type { DiscoveryProbe, DiscoveryResult, Platform } from "../core/process.js";
import { currentPlatform } from "./platform.js";

export const DEFAULT_EXECUTABLE = "vibe-acp";

/** User-facing install hint used by NotInstalledError. */
export const INSTALL_INSTRUCTION =
  'Install the official Mistral Vibe CLI with "uv tool install mistral-vibe" ' +
  "(https://docs.mistral.ai/vibe/code/cli/install-setup), then retry.";

export interface DiscoveryDeps {
  readonly platform?: Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  /** Injectable for platform tests; defaults to a real access(2) check. */
  readonly probe?: (candidate: string, platform: Platform) => Promise<DiscoveryProbe>;
  /** Injectable known install directories; defaults to the per-platform list. */
  readonly knownLocations?: readonly string[];
}

/** Filesystem probe: distinguishes "missing" from "present but not executable". */
export async function defaultProbe(candidate: string, platform: Platform): Promise<DiscoveryProbe> {
  const exists = await canAccess(candidate, constants.F_OK);
  if (!exists) return { path: candidate, exists: false, executable: false };
  const executable = await canAccess(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
  return { path: candidate, exists: true, executable };
}

/** Resolves the executable or throws a NotInstalledError with install guidance. */
export async function resolveExecutable(
  configuredPath?: string,
  deps: DiscoveryDeps = {},
): Promise<string> {
  const result = await discoverExecutable(configuredPath, deps);
  if (result.found && result.executablePath !== null) return result.executablePath;
  throw new NotInstalledError(notInstalledMessage(result, configuredPath));
}

/** Full discovery record, including every candidate that was probed. */
export async function discoverExecutable(
  configuredPath?: string,
  deps: DiscoveryDeps = {},
): Promise<DiscoveryResult> {
  const platform = deps.platform ?? currentPlatform();
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const probe = deps.probe ?? defaultProbe;
  const paths = pathModule(platform);
  const probes: DiscoveryProbe[] = [];
  const configured = configuredPath?.trim() ?? "";

  const tryCandidate = async (candidate: string): Promise<boolean> => {
    const result = await probe(candidate, platform);
    probes.push(result);
    return result.executable;
  };

  // 1. Explicit path from config: a value containing a separator (or absolute)
  // is trusted as a location and never silently replaced by another binary.
  if (configured.length > 0 && !isBareName(configured)) {
    const base = paths.isAbsolute(configured) ? configured : paths.resolve(cwd, configured);
    for (const candidate of withWindowsExtension(base, platform)) {
      if (await tryCandidate(candidate)) {
        return { found: true, executablePath: candidate, source: "config", probes, platform };
      }
    }
    return { found: false, executablePath: null, source: "config", probes, platform };
  }

  const requested = configured.length > 0 ? configured : DEFAULT_EXECUTABLE;
  const names = executableNames(requested, platform);

  // 2. PATH. GUI-launched clients inherit a different PATH, which is exactly
  // why the known locations below exist as a fallback.
  for (const directory of splitPathList(readEnv(env, "PATH", platform), platform)) {
    for (const name of names) {
      const candidate = paths.resolve(cwd, directory, name);
      if (await tryCandidate(candidate)) {
        return { found: true, executablePath: candidate, source: "path", probes, platform };
      }
    }
  }

  // 3. Known install locations (official installer / uv tool layout).
  // The default name falls back to the vibe locations; a caller asking
  // for another bare name (e.g. the provider's bridge `node`, N5) may
  // supply its own locations, and only those are searched.
  const usesDefaultName = requested.toLowerCase() === DEFAULT_EXECUTABLE;
  const locations =
    deps.knownLocations ?? (usesDefaultName ? defaultKnownLocations(platform, env) : []);
  if (locations.length > 0) {
    const knownNames = executableNames(requested, platform);
    for (const directory of locations) {
      for (const name of knownNames) {
        const candidate = paths.resolve(directory, name);
        if (await tryCandidate(candidate)) {
          return { found: true, executablePath: candidate, source: "known-location", probes, platform };
        }
      }
    }
  }

  return {
    found: false,
    executablePath: null,
    source: usesDefaultName || locations.length > 0 ? "known-location" : "path",
    probes,
    platform,
  };
}

/** Install guidance for a failed discovery; lists what was actually checked. */
export function notInstalledMessage(result: DiscoveryResult, configuredPath?: string): string {
  const configured = configuredPath?.trim() ?? "";
  const requested = configured.length > 0 ? configured : DEFAULT_EXECUTABLE;
  const searched = result.probes.length;
  const head =
    configured.length > 0 && result.source === "config"
      ? `Configured vibe-acp path "${configured}" was not found or is not executable on ${result.platform}.`
      : `"${requested}" was not found on PATH or in the known install locations on ${result.platform}` +
        (searched > 0 ? ` (${searched} candidate(s) checked).` : ".");
  const dirs = checkedDirectories(result);
  const checked = dirs.length > 0 ? ` Checked: ${dirs.join(", ")}.` : "";
  return (
    `${head}${checked} ${INSTALL_INSTRUCTION} ` +
    "If it is installed outside the standard location, pass its absolute path with --vibe-acp " +
    '(or set VIBE_ACP_CLIENT_VIBE_ACP); in an embedding provider, set the "binary" option instead.'
  );
}

/** Unique candidate directories, capped so the diagnostic line stays readable. */
function checkedDirectories(result: DiscoveryResult): readonly string[] {
  const paths = pathModule(result.platform);
  const seen = new Set<string>();
  for (const probe of result.probes) {
    seen.add(paths.dirname(probe.path));
    if (seen.size >= 6) break;
  }
  return [...seen];
}

function defaultKnownLocations(
  platform: Platform,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const paths = pathModule(platform);
  const locations: string[] = [];
  if (platform === "win32") {
    const appData = readEnv(env, "APPDATA", "win32");
    const localAppData = readEnv(env, "LOCALAPPDATA", platform);
    const userProfile = readEnv(env, "USERPROFILE", platform);
    if (localAppData !== undefined) {
      locations.push(paths.join(localAppData, "Programs", "vibe"));
    }
    // uv tool installs the current package under mistral-vibe; older
    // versions used the vibe tool name. Both environments can hold the
    // Scripts directory depending on which uv data directory is configured.
    if (appData !== undefined) {
      locations.push(paths.join(appData, "uv", "tools", "mistral-vibe", "Scripts"));
    }
    if (localAppData !== undefined) {
      locations.push(paths.join(localAppData, "uv", "tools", "mistral-vibe", "Scripts"));
      locations.push(paths.join(localAppData, "uv", "tools", "vibe", "Scripts"));
    }
    if (userProfile !== undefined) locations.push(paths.join(userProfile, ".local", "bin"));
    return locations;
  }
  const home = readEnv(env, "HOME", platform);
  if (home !== undefined) locations.push(paths.join(home, ".local", "bin"));
  locations.push("/usr/local/bin", "/opt/homebrew/bin");
  if (platform === "darwin") locations.push("/opt/local/bin");
  return locations;
}

function executableNames(requested: string, platform: Platform): readonly string[] {
  if (platform !== "win32") return [requested];
  if (/\.[^\\/]+$/u.test(requested)) return [requested];
  return [`${requested}.exe`, requested];
}

function withWindowsExtension(candidate: string, platform: Platform): readonly string[] {
  if (platform !== "win32") return [candidate];
  if (/\.[^\\/]+$/u.test(candidate)) return [candidate];
  return [`${candidate}.exe`, candidate];
}

function isBareName(candidate: string): boolean {
  return !candidate.includes("/") && !candidate.includes("\\");
}

function pathModule(platform: Platform): PlatformPath {
  return platform === "win32" ? win32 : posix;
}

function pathSeparator(platform: Platform): string {
  return platform === "win32" ? ";" : ":";
}

function splitPathList(raw: string | undefined, platform: Platform): readonly string[] {
  if (raw === undefined) return [];
  return raw
    .split(pathSeparator(platform))
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
    .filter((entry) => entry.length > 0);
}

/** Reads an env var, matching case-insensitively on Windows. */
function readEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  platform: Platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform !== "win32") return undefined;
  const upper = key.toUpperCase();
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === upper) return value;
  }
  return undefined;
}

async function canAccess(candidate: string, mode: number): Promise<boolean> {
  try {
    await access(candidate, mode);
    return true;
  } catch {
    return false;
  }
}
