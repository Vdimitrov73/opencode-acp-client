/**
 * Discovery result cache (Phase 1, R8), adapted from PVLPM/opencode-vibe-agent
 * `src/catalog.ts` caching (MIT License; see NOTICE in this package).
 *
 * One bounded JSON file in OpenCode's config directory, keyed by the
 * configured binary (or the default resolution chain) and the runtime
 * version the cached discovery reported, with a 6-hour TTL and a schema
 * version. A hit skips the throwaway discovery session entirely; a stale,
 * mismatched, oversized or malformed file is a miss. Placeholder results
 * are never cached. The cache file is package state, not a credential
 * surface: it holds model ids, thinking levels and metadata only.
 */

import { readFileSync, writeFileSync } from "node:fs";
import type { DiscoveredModel } from "./discovery.js";

// v2 (F11): thinking levels are no longer filter-probed; cached v1
// catalogues may have dropped advertised levels and must re-probe.
export const CATALOG_CACHE_VERSION = 2;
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
