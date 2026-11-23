/**
 * Config manager: load/save/validate (docs/architecture.md 7.8, task T17).
 *
 * `config.json` in the platform config directory is the only persisted file.
 * Loading applies the strict zod schema on top of the defaults, so every field
 * that is absent gets its default and any unknown key fails closed with a
 * ConfigError (exit code 2). Saving validates first and writes atomically with
 * owner-only permissions.
 *
 * Fields use the names locked by src/core/config.ts: `exePath` is the harness
 * executable, `extraArgs` its argument array, `permissionPolicy` the default
 * permission answer (ask-only today; there is no auto-allow value), and
 * `theme` is auto/dark/light. The task's friendlier names map onto these and
 * are intentionally not duplicated, so there is one spelling per setting.
 */

import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ConfigPaths } from "../core/config.js";
import { ConfigError } from "../core/errors.js";
import { resolveConfigPaths, type ConfigPathOptions } from "./paths.js";
import {
  CLIENT_CONFIG_KEYS,
  defaultClientConfig,
  parseClientConfig,
  type ClientConfig,
  type ClientConfigKey,
  type ConfigOrigin,
} from "./schema.js";

/** Filesystem surface used by ConfigManager; injectable so tests can record every path asked for. */
export interface ConfigFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(
    path: string,
    data: string,
    options: { encoding: "utf8"; mode?: number },
  ): Promise<void>;
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<unknown>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
}

export function createNodeConfigFs(): ConfigFs {
  return {
    readFile: (path, encoding) => readFile(path, encoding),
    writeFile: (path, data, options) => writeFile(path, data, options),
    mkdir: (path, options) => mkdir(path, options),
    rename: (from, to) => rename(from, to),
    unlink: (path) => unlink(path),
    chmod: (path, mode) => chmod(path, mode),
  };
}

export interface ConfigManagerOptions extends ConfigPathOptions {
  /** Resolved paths override; otherwise derived from env/platform. */
  readonly paths?: ConfigPaths;
  /** Filesystem override for tests; defaults to node:fs/promises. */
  readonly fs?: ConfigFs;
}

/** Origin of each setting after the latest load. */
export type ConfigOrigins = Readonly<Record<ClientConfigKey, ConfigOrigin>>;

export class ConfigManager {
  private readonly fileSystem: ConfigFs;
  private readonly resolvedPaths: ConfigPaths;
  private cachedConfig: ClientConfig | null = null;
  private originsMap: Record<ClientConfigKey, ConfigOrigin>;

  constructor(options: ConfigManagerOptions = {}) {
    this.resolvedPaths = options.paths ?? resolveConfigPaths(options);
    this.fileSystem = options.fs ?? createNodeConfigFs();
    this.originsMap = defaultOrigins();
  }

  /** Pure path resolution for this manager's environment. */
  paths(): ConfigPaths {
    return this.resolvedPaths;
  }

  /** Last loaded/saved config, or fresh defaults when nothing was loaded yet. */
  getConfig(): ClientConfig {
    return this.cachedConfig ?? defaultClientConfig();
  }

  get origins(): ConfigOrigins {
    return { ...this.originsMap };
  }

  validate(candidate: unknown): ClientConfig {
    return parseClientConfig(candidate);
  }

  /** Loads config.json (if present) and merges CLI-style overrides on top. */
  async load(overrides: Partial<ClientConfig> = {}): Promise<ClientConfig> {
    const fileValues = await this.readFileConfig();
    const merged: Record<string, unknown> = { ...fileValues, ...definedEntries(overrides) };
    const config = parseClientConfig(merged);
    this.cachedConfig = config;
    this.originsMap = buildOrigins(fileValues, overrides);
    return config;
  }

  async save(config: ClientConfig): Promise<void> {
    const validated = parseClientConfig(config);
    const configFile = this.resolvedPaths.configFile;
    const directory = dirname(configFile);
    await this.fileSystem.mkdir(directory, { recursive: true, mode: 0o700 });
    await bestEffortChmod(this.fileSystem, directory, 0o700);

    const serialized = `${JSON.stringify(validated, null, 2)}\n`;
    const temporary = `${configFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      await this.fileSystem.writeFile(temporary, serialized, { encoding: "utf8", mode: 0o600 });
      await this.fileSystem.rename(temporary, configFile);
    } catch (error) {
      await this.fileSystem.unlink(temporary).catch(() => undefined);
      throw new ConfigError("cannot write configuration file", {
        detail: configFile,
        cause: error,
      });
    }
    await bestEffortChmod(this.fileSystem, configFile, 0o600);
    this.cachedConfig = validated;
    this.originsMap = buildOrigins(validated, {});
  }

  private async readFileConfig(): Promise<Record<string, unknown>> {
    const configFile = this.resolvedPaths.configFile;
    let text: string;
    try {
      text = await this.fileSystem.readFile(configFile, "utf8");
    } catch (error) {
      if (isNotFound(error)) return {};
      throw new ConfigError("cannot read configuration file", { detail: configFile, cause: error });
    }
    const withoutBom = text.replace(/^\uFEFF/, "");
    if (withoutBom.trim() === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(withoutBom);
    } catch (error) {
      throw new ConfigError("configuration file is not valid JSON", {
        detail: configFile,
        cause: error,
      });
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ConfigError("configuration file must contain a JSON object", {
        detail: configFile,
      });
    }
    return parsed as Record<string, unknown>;
  }
}

export function createConfigManager(options: ConfigManagerOptions = {}): ConfigManager {
  return new ConfigManager(options);
}

let cachedConfig: ClientConfig | null = null;

/** Loads config through a fresh manager and caches the result for getConfig(). */
export async function loadConfig(options: ConfigManagerOptions = {}): Promise<ClientConfig> {
  const config = await new ConfigManager(options).load();
  cachedConfig = config;
  return config;
}

/** Validates, persists and caches the config. */
export async function saveConfig(
  config: ClientConfig,
  options: ConfigManagerOptions = {},
): Promise<void> {
  await new ConfigManager(options).save(config);
  cachedConfig = config;
}

/** Last loaded/saved config, or the defaults before the first load. */
export function getConfig(): ClientConfig {
  return cachedConfig ?? defaultClientConfig();
}

/** Clears the module-level cache (tests only). */
export function resetConfigCache(): void {
  cachedConfig = null;
}

function defaultOrigins(): Record<ClientConfigKey, ConfigOrigin> {
  const origins = {} as Record<ClientConfigKey, ConfigOrigin>;
  for (const key of CLIENT_CONFIG_KEYS) origins[key] = "default";
  return origins;
}

function buildOrigins(
  fileValues: Readonly<Record<string, unknown>> | Partial<ClientConfig>,
  overrides: Partial<ClientConfig>,
): Record<ClientConfigKey, ConfigOrigin> {
  const origins = defaultOrigins();
  const known = new Set<string>(CLIENT_CONFIG_KEYS);
  for (const key of Object.keys(fileValues)) {
    if (known.has(key)) origins[key as ClientConfigKey] = "file";
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined && known.has(key)) origins[key as ClientConfigKey] = "cli";
  }
  return origins;
}

function definedEntries(values: Partial<ClientConfig>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) output[key] = value;
  }
  return output;
}

async function bestEffortChmod(fs: ConfigFs, path: string, mode: number): Promise<void> {
  try {
    await fs.chmod(path, mode);
  } catch {
    // Windows has no POSIX mode bits; the write already happened.
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === "ENOENT"
  );
}
