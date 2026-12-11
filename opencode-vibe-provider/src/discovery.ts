/**
 * Model discovery: one throwaway vibe-acp session (initialize + session/new,
 * never a prompt) whose advertised `model` config choices become OpenCode
 * models. For each alias the session is switched to that model and its
 * advertised `thinking` choices are read back as variants. Choices that are
 * the same model under canonical name and alias collapse to one published
 * model carrying the catalogue/admin context and vision metadata
 * (limits.ts). Failures degrade
 * to a single placeholder model whose reply is the fix, like the reference
 * provider app: activation never fails because the runtime is unavailable.
 */

import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import { readCatalogCache, writeCatalogCache } from "./catalog-cache.js";
import { thinkingOptionId } from "./prompt.js";
import {
  readModelMetadata,
  vibeHomeDir,
  type ModelMetadata,
  type ModelMetadataIndex,
} from "./limits.js";

export const MIN_RUNTIME_VERSION = "3.2.0";
export const NOT_INSTALLED_MODEL = "vibe-not-installed";
export const OUTDATED_MODEL = "vibe-outdated";

export const NOT_INSTALLED_TEXT =
  "Mistral Vibe (vibe-acp) was not found or could not start. Install it with " +
  "`uv tool install mistral-vibe`, sign in once with `vibe --setup`, then " +
  "restart OpenCode. Nothing was sent to Vibe.";

export const OUTDATED_TEXT =
  "The installed vibe-acp is older than the minimum supported version " +
  `(${MIN_RUNTIME_VERSION}). Upgrade it with \`uv tool upgrade mistral-vibe\`, ` +
  "then restart OpenCode. Nothing was sent to Vibe.";

export interface DiscoveredModel {
  readonly id: string;
  readonly thinking: readonly string[];
  /** Context window from Vibe's model metadata, when known. */
  readonly context?: number;
  /** Vision support from Vibe's model metadata, when known. */
  readonly vision?: boolean;
  /** Every advertised id collapsed into this model (canonical + aliases). */
  readonly aliases?: readonly string[];
}

export type Discovery =
  | {
      readonly kind: "ok";
      readonly models: readonly DiscoveredModel[];
      readonly image: boolean;
      /** Runtime version the discovery ran against (cache fingerprint). */
      readonly version?: string;
    }
  | {
      readonly kind: "placeholder";
      readonly modelId: typeof NOT_INSTALLED_MODEL | typeof OUTDATED_MODEL;
      readonly text: string;
    };

export interface DiscoveryDeps {
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly projectDir: string;
  readonly executablePath?: string;
  readonly agentArgs?: readonly string[];
  /**
   * Runtime floor for the outdated placeholder. Defaults to
   * MIN_RUNTIME_VERSION; null disables the check (tests against agents that
   * do not report a real version, e.g. the fake agent's 0.0.0-test).
   */
  readonly minVersion?: string | null;
  /** Model metadata index (defaults to reading the Vibe home files). */
  readonly metadata?: ModelMetadataIndex;
  /** Vibe home override for metadata reads (tests). */
  readonly homeDir?: string;
  /** Discovery cache file (Phase 1, R8); absent disables caching. */
  readonly cachePath?: string;
  /** Cache fingerprint key (configured binary or "path-default"). */
  readonly cacheKey?: string;
  /** Clock for TTL decisions (tests). */
  readonly now?: () => number;
}

export async function discoverModels(deps: DiscoveryDeps): Promise<Discovery> {
  const createAgent = deps.createAgent ?? createVibeAgent;
  const floor = deps.minVersion === undefined ? MIN_RUNTIME_VERSION : deps.minVersion;
  const now = deps.now ?? Date.now;
  const cacheKey = deps.cacheKey ?? "path-default";
  if (deps.cachePath !== undefined) {
    const cached = readCatalogCache(deps.cachePath, cacheKey, now());
    if (
      cached !== undefined &&
      (floor === null || meetsFloor(cached.version, floor))
    ) {
      return {
        kind: "ok",
        models: cached.models,
        image: cached.image,
        version: cached.version,
      };
    }
  }
  let agent: VibeAgent | null = null;
  try {
    agent = await createAgent({
      projectDir: deps.projectDir,
      handlers: { fs: false, terminal: false },
      ...(deps.executablePath === undefined ? {} : { executablePath: deps.executablePath }),
      ...(deps.agentArgs === undefined ? {} : { args: [...deps.agentArgs] }),
    });
    if (floor !== null && !meetsFloor(agent.ledger.agentInfo.version, floor)) {
      return { kind: "placeholder", modelId: OUTDATED_MODEL, text: OUTDATED_TEXT };
    }
    const handle = await agent.createSession();
    const modelOption = handle.configOptions?.find((option) => option.id === "model");
    const aliases = (modelOption?.options ?? []).map((choice) => choice.value);
    if (aliases.length === 0) {
      return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
    }
    // Group advertised ids by canonical model (alias and name collapse to
    // one published model), preserving advertisement order.
    const metadata = deps.metadata ?? readModelMetadata(deps.homeDir ?? vibeHomeDir());
    const groups = new Map<string, { ids: string[]; meta: ModelMetadata | null }>();
    for (const alias of aliases) {
      const meta = metadata.byAnyId.get(alias) ?? null;
      const key = meta?.canonicalId ?? alias;
      const group = groups.get(key) ?? { ids: [], meta };
      group.ids.push(alias);
      groups.set(key, group);
    }

    // Levels a model's own choice carries in `_meta.thinking_levels` are
    // readable without switching to it; the switch-and-read-back loop below
    // is only the fallback for a runtime that names none.
    const levelsById = new Map<string, readonly string[]>();
    for (const choice of modelOption?.options ?? []) {
      if (choice.thinkingLevels !== undefined && choice.thinkingLevels.length > 0) {
        levelsById.set(choice.value, choice.thinkingLevels);
      }
    }

    const models: DiscoveredModel[] = [];
    for (const group of groups.values()) {
      const preferred =
        group.meta !== null && group.ids.includes(group.meta.preferredId)
          ? group.meta.preferredId
          : (group.ids[0] as string);
      const ordered = [preferred, ...group.ids.filter((id) => id !== preferred)];
      const metaLevels = levelsById.get(preferred);
      if (metaLevels !== undefined) {
        models.push({
          id: preferred,
          thinking: [...metaLevels],
          aliases: [...group.ids],
          ...(group.meta?.context === undefined ? {} : { context: group.meta.context }),
          ...(group.meta?.vision === undefined ? {} : { vision: group.meta.vision }),
        });
        continue;
      }
      const thinking = new Set<string>();
      let switched = false;
      for (const id of ordered) {
        try {
          await agent.setModel(id);
          switched = true;
        } catch {
          // An id the runtime will not switch to cannot serve calls; try the
          // group's other id (usually the same model under its other name).
          continue;
        }
        const activeOptions = agent.session.active?.configOptions;
        const thinkingId = thinkingOptionId(activeOptions);
        for (const level of
          activeOptions?.find((option) => option.id === thinkingId)
            ?.options?.map((choice) => choice.value) ?? []) {
          thinking.add(level);
        }
        break;
      }
      if (!switched) continue;
      models.push({
        id: preferred,
        thinking: [...thinking],
        aliases: [...group.ids],
        ...(group.meta?.context === undefined ? {} : { context: group.meta.context }),
        ...(group.meta?.vision === undefined ? {} : { vision: group.meta.vision }),
      });
    }
    if (models.length === 0) {
      return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
    }
    const image = agent.ledger.raw.agentCapabilities?.promptCapabilities?.image === true;
    const version = agent.ledger.agentInfo.version;
    if (deps.cachePath !== undefined) {
      writeCatalogCache(deps.cachePath, {
        v: 1,
        fetchedAt: now(),
        key: cacheKey,
        version,
        image,
        models,
      });
    }
    return { kind: "ok", models, image, version };
  } catch {
    return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
  } finally {
    if (agent !== null) {
      try {
        await agent.dispose();
      } catch {
        // Discovery is best effort; the placeholder path covers a wedged child.
      }
    }
  }
}

function meetsFloor(version: string, floorText: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (match === null) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const floorMatch = /^(\d+)\.(\d+)\.(\d+)/.exec(floorText.trim());
  const floor =
    floorMatch === null
      ? [3, 2, 0]
      : [Number(floorMatch[1]), Number(floorMatch[2]), Number(floorMatch[3])];
  for (let index = 0; index < 3; index += 1) {
    const actual = parts[index] ?? 0;
    const required = floor[index] ?? 0;
    if (actual !== required) return actual > required;
  }
  return true;
}
