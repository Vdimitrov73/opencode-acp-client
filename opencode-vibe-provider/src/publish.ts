/**
 * Builds the provider descriptor handed to `ctx.provider.transform`: one
 * `vibe-agent` provider whose models are the discovered Vibe aliases, each
 * thinking level a variant, plus the single placeholder model when discovery
 * found no usable runtime.
 */

import { Model, Provider } from "@opencode/plugin";
import type { Discovery, DiscoveredModel } from "./discovery.js";

export const PROVIDER_ID = "vibe-agent";
export const PROVIDER_NAME = "Vibe Agent";
export const PACKAGE_NAME = "opencode-vibe-provider";
export const PROVIDER_PACKAGE = `aisdk:${PACKAGE_NAME}`;

const THINKING_RANK = ["off", "low", "medium", "high", "xhigh", "max"] as const;

export function strongestThinking(levels: readonly string[]): string | null {
  if (levels.length === 0) return null;
  let best: string | null = null;
  let bestRank = -1;
  for (const level of levels) {
    const rank = (THINKING_RANK as readonly string[]).indexOf(level);
    if (rank > bestRank) {
      bestRank = rank;
      best = level;
    }
  }
  return best ?? (levels[levels.length - 1] ?? null);
}

export interface ProviderCatalog {
  readonly info: Provider.Info;
  readonly models: readonly Model.Info[];
}

export function buildCatalog(discovery: Discovery): ProviderCatalog {
  const info = providerInfo();
  if (discovery.kind === "placeholder") {
    return {
      info,
      models: [
        modelInfo({
          id: discovery.modelId,
          thinking: [],
          name: `${PROVIDER_NAME} unavailable`,
          image: false,
        }),
      ],
    };
  }
  return {
    info,
    models: discovery.models.map((model) =>
      modelInfo({
        id: model.id,
        thinking: model.thinking,
        name: model.id,
        image: discovery.image,
      }),
    ),
  };
}

function providerInfo(): Provider.Info {
  try {
    const empty = Provider.Info.empty(Provider.ID.make(PROVIDER_ID));
    return {
      ...empty,
      name: PROVIDER_NAME,
      activation: "auto",
      package: PROVIDER_PACKAGE,
    } as Provider.Info;
  } catch {
    return {
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      activation: "auto",
      package: PROVIDER_PACKAGE,
    } as unknown as Provider.Info;
  }
}

function modelInfo(input: {
  readonly id: string;
  readonly thinking: readonly string[];
  readonly name: string;
  readonly image: boolean;
}): Model.Info {
  let defaults: Model.Info | null = null;
  try {
    defaults = Model.Info.default(
      Provider.ID.make(PROVIDER_ID),
      Model.ID.make(input.id),
    );
  } catch {
    defaults = null;
  }
  const base = (defaults ?? {}) as Record<string, unknown>;
  const capabilities = (base["capabilities"] ?? {}) as Record<string, unknown>;
  const limit = (base["limit"] ?? {}) as Record<string, unknown>;
  const strongest = strongestThinking(input.thinking);
  return {
    ...base,
    name: input.name,
    capabilities: {
      ...capabilities,
      tools: true,
      input: input.image ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    limit: {
      context: typeof limit["context"] === "number" ? limit["context"] : 200_000,
      output: typeof limit["output"] === "number" ? limit["output"] : 0,
    },
    variants: input.thinking.map((level) => ({
      id: level,
      settings: { thinking: level },
    })),
    ...(strongest === null ? {} : { settings: { thinking: strongest } }),
  } as unknown as Model.Info;
}

export type { DiscoveredModel };
