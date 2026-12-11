/**
 * Plugin-generation routing (Phase 1, R9), adapted from PVLPM/opencode-vibe-agent
 * `src/runtime/router.ts` (MIT License; see NOTICE in this package).
 *
 * OpenCode caches one language model per location and can serve it again
 * after this plugin's hooks are replaced by a reload, which would run the
 * cached model against a disposed registry. Each activation registers its
 * session registry under a fresh generation id in a process-global map;
 * the `model.request` hook stamps that id on every request and the
 * language model resolves the live registry per request. The map lives on
 * `globalThis` under a `Symbol.for` key precisely because a reload
 * re-imports the module: a module-level map would come back empty in the
 * instance that replaced it.
 */

import type { SessionRegistry } from "./sessions.js";

/** Header the model.request hook stamps with the serving generation id. */
export const GENERATION_HEADER = "x-vibe-agent-generation";

const REGISTRY_KEY = Symbol.for("opencode-acp-client.vibe-generations");

type GenerationMap = Map<string, SessionRegistry>;

function generations(): GenerationMap {
  const host = globalThis as unknown as Record<symbol, unknown>;
  const existing = host[REGISTRY_KEY];
  if (existing instanceof Map) return existing as GenerationMap;
  const created: GenerationMap = new Map();
  host[REGISTRY_KEY] = created;
  return created;
}

export function registerGeneration(id: string, registry: SessionRegistry): void {
  generations().set(id, registry);
}

export function resolveGeneration(id: string): SessionRegistry | undefined {
  return generations().get(id);
}

/** Removes a generation only when it still points at the same registry. */
export function retireGeneration(id: string, registry: SessionRegistry): void {
  const map = generations();
  if (map.get(id) === registry) map.delete(id);
}
