/**
 * Bridge interpreter resolution (N5).
 *
 * Vibe spawns `bridge.mjs` under whatever `command` the session's MCP
 * descriptor carries, so that command must be an absolute path to a real
 * Node executable - the literal `"node"` depends on a PATH the
 * GUI-launched host may not have, and `process.execPath` may be a
 * packaged host binary rather than Node at all (never used here).
 *
 * Resolution reuses the core discovery chain (`discoverExecutable` via
 * the facade): an explicit `VIBE_AGENT_BRIDGE_BINARY` override first
 * (absolute path, or a bare name resolved on PATH; an unresolvable
 * override never silently falls through to another install), then
 * `node` on PATH, then the standard per-platform Node install
 * locations. Failure is a value, not a throw: the caller disables the
 * bridge with the returned diagnostic and keeps serving the provider.
 */

import { posix, win32 } from "node:path";
import {
  discoverExecutable,
  type DiscoveryDeps,
  type Platform,
} from "vibe-acp-client/vibe";

export const BRIDGE_BINARY_ENV = "VIBE_AGENT_BRIDGE_BINARY";

export type BridgeBinaryResolution =
  | {
      readonly ok: true;
      readonly binary: string;
      readonly source: "override" | "path" | "known-location";
    }
  | {
      readonly ok: false;
      readonly reason: "override-invalid" | "not-found";
      readonly detail: string;
    };

export interface BridgeBinaryDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: Platform;
  readonly probe?: DiscoveryDeps["probe"];
  /** Injectable known install directories; defaults to the Node locations. */
  readonly knownLocations?: readonly string[];
  /** Explicit `bridgeBinary` from vibe-agent.json or plugin options. */
  readonly configBinary?: string;
}

function pathModule(platform: Platform) {
  return platform === "win32" ? win32 : posix;
}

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

/** Standard Node.js install directories (the GUI-PATH fallback of last resort). */
export function defaultNodeLocations(
  platform: Platform,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const paths = pathModule(platform);
  if (platform === "win32") {
    const locations: string[] = [];
    for (const key of ["ProgramFiles", "ProgramFiles(x86)"] as const) {
      const base = readEnv(env, key, platform);
      if (base !== undefined) locations.push(paths.join(base, "nodejs"));
    }
    const localAppData = readEnv(env, "LOCALAPPDATA", platform);
    if (localAppData !== undefined) {
      locations.push(paths.join(localAppData, "Programs", "nodejs"));
    }
    locations.push("C:\\Program Files\\nodejs");
    return locations;
  }
  const locations = ["/usr/local/bin", "/usr/bin"];
  if (platform === "darwin") locations.push("/opt/homebrew/bin", "/opt/local/bin");
  return locations;
}

/**
 * Resolves the `node` that runs `bridge.mjs`, or explains why the bridge
 * must stay disabled. Never considers `process.execPath`.
 */
export async function resolveBridgeBinary(
  deps: BridgeBinaryDeps = {},
): Promise<BridgeBinaryResolution> {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? (process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux");
  const shared: DiscoveryDeps = {
    platform,
    env,
    ...(deps.probe === undefined ? {} : { probe: deps.probe }),
  };

  const configured = deps.configBinary?.trim() ?? "";
  const override = configured.length > 0 ? configured : (env[BRIDGE_BINARY_ENV]?.trim() ?? "");
  const overrideName = configured.length > 0 ? "bridgeBinary" : BRIDGE_BINARY_ENV;
  if (override.length > 0) {
    const result = await discoverExecutable(override, { ...shared, knownLocations: [] });
    if (result.found && result.executablePath !== null) {
      return { ok: true, binary: result.executablePath, source: "override" };
    }
    return {
      ok: false,
      reason: "override-invalid",
      detail:
        `vibe-agent: ${overrideName}="${override}" did not resolve to an executable ` +
        `Node.js on ${platform}, so the host-tools bridge is disabled (the provider ` +
        `keeps serving). Fix the override or unset it to use PATH discovery.`,
    };
  }

  const result = await discoverExecutable("node", {
    ...shared,
    knownLocations: deps.knownLocations ?? defaultNodeLocations(platform, env),
  });
  if (result.found && result.executablePath !== null) {
    return {
      ok: true,
      binary: result.executablePath,
      source: result.source === "known-location" ? "known-location" : "path",
    };
  }
  return {
    ok: false,
    reason: "not-found",
    detail:
      `vibe-agent: no Node.js executable found on PATH or in the standard install ` +
      `locations on ${platform}, so the host-tools bridge is disabled (the provider ` +
      `keeps serving). Install Node.js or set ${BRIDGE_BINARY_ENV} to its absolute path.`,
  };
}
