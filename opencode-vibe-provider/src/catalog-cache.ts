/**
 * Discovery result cache (Phase 1, R8), adapted from PVLPM/opencode-vibe-agent
 * `src/catalog.ts` caching (MIT License; see NOTICE in this package).
 *
 * One bounded JSON file in OpenCode's config directory, keyed by the
 * configured binary (or the default resolution chain), the resolved binary
 * path and its mtime, the Vibe `config.toml` path and mtime when present, and
 * the cache schema version, with a 6-hour TTL. A hit skips the throwaway
 * discovery session entirely; a stale, mismatched, oversized or malformed
 * file is a miss. Placeholder results are never cached. The cache file is
 * package state, not a credential surface: it holds model ids, thinking levels
 * and metadata only.
 */

import { rmSync, readFileSync, writeFileSync } from "node:fs";
import type { DiscoveredModel } from "./discovery.js";

// v3: the cache key now carries the resolved binary path/mtime and the
// config.toml path/mtime in addition to the schema version, so model changes
// in config.toml or vibe-acp upgrades invalidate stale catalogues.
export const CATALOG_CACHE_VERSION = 3;
export const CATALOG_TTL_MS = 6 * 60 * 60_000;
const MAX_CACHE_BYTES = 1024 * 1024;

export interface CatalogCacheRow {
  readonly v: number;
  readonly fetchedAt: number;
  readonly key: string;
  readonly version: string;
  readonly image: boolean;
  readonly models: readonly DiscoveredModel[];
}

export interface CatalogCacheKeyParts {
  /** Configured binary (or "path-default") used by the discovery cache. */
  readonly key: string;
  /** Resolved `vibe-acp` executable path, when discovery found one. */
  readonly resolvedBinaryPath?: string;
  /** Mtime of the resolved binary; undefined when stat failed. */
  readonly binaryMtimeMs?: number;
  /** Path of the Vibe `config.toml` whose mtime is part of the key. */
  readonly configTomlPath?: string;
  /** Mtime of `config.toml`; undefined when the file is absent. */
  readonly configTomlMtimeMs?: number;
}

/**
 * Stable cache key carrying the schema version plus every runtime fingerprint
 * that can change the advertised model catalogue.
 */
export function buildCatalogCacheKey(parts: CatalogCacheKeyParts): string {
  return JSON.stringify({
    v: CATALOG_CACHE_VERSION,
    key: parts.key,
    binaryPath: parts.resolvedBinaryPath ?? null,
    binaryMtimeMs: parts.binaryMtimeMs ?? null,
    configTomlPath: parts.configTomlPath ?? null,
    configTomlMtimeMs: parts.configTomlMtimeMs ?? null,
  });
}

/** True when the environment requests an explicit catalogue cache rebuild. */
export function shouldRefreshCatalog(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const value = env["VIBE_REFRESH_CATALOG"]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

/** Best-effort removal of the cache file before an explicit refresh. */
export function clearCatalogCache(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // The read below still bypasses the cache; a failed unlink costs nothing.
  }
}

function isDiscoveredModel(value: unknown): value is DiscoveredModel {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["id"] === "string" &&
    record["id"].length > 0 &&
    Array.isArray(record["thinking"]) &&
    record["thinking"].every((level) => typeof level === "string")
  );
}

/** Fresh cache row for `key`, or undefined on any miss-shape. */
export function readCatalogCache(
  path: string,
  key: string,
  now: number,
): CatalogCacheRow | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  if (text.length > MAX_CACHE_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const row = parsed as Record<string, unknown>;
  if (row["v"] !== CATALOG_CACHE_VERSION) return undefined;
  if (row["key"] !== key) return undefined;
  const fetchedAt = row["fetchedAt"];
  if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return undefined;
  if (now - fetchedAt < 0 || now - fetchedAt > CATALOG_TTL_MS) return undefined;
  if (typeof row["version"] !== "string" || typeof row["image"] !== "boolean") return undefined;
  if (!Array.isArray(row["models"]) || row["models"].length === 0) return undefined;
  if (!row["models"].every(isDiscoveredModel)) return undefined;
  return row as unknown as CatalogCacheRow;
}

/** Best-effort cache write; a failure costs the next activation one rediscovery. */
export function writeCatalogCache(
  path: string,
  row: CatalogCacheRow,
): void {
  try {
    writeFileSync(path, JSON.stringify(row), "utf8");
  } catch {
    // The catalogue is still served from this discovery.
  }
}
