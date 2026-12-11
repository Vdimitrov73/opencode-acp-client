/**
 * Model discovery: one throwaway vibe-acp session (initialize + session/new,
 * never a prompt) whose advertised `model` config choices become OpenCode
 * models. For each alias the session is switched to that model and its
 * advertised `thinking` choices are read back as variants. Failures degrade
 * to a single placeholder model whose reply is the fix, like the reference
 * provider app: activation never fails because the runtime is unavailable.
 */

import {
  createVibeAgent,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";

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
}

export type Discovery =
  | {
      readonly kind: "ok";
      readonly models: readonly DiscoveredModel[];
      readonly image: boolean;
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
}

export async function discoverModels(deps: DiscoveryDeps): Promise<Discovery> {
  const createAgent = deps.createAgent ?? createVibeAgent;
  let agent: VibeAgent | null = null;
  try {
    agent = await createAgent({
      projectDir: deps.projectDir,
      ...(deps.executablePath === undefined ? {} : { executablePath: deps.executablePath }),
      ...(deps.agentArgs === undefined ? {} : { args: [...deps.agentArgs] }),
    });
    const floor = deps.minVersion === undefined ? MIN_RUNTIME_VERSION : deps.minVersion;
    if (floor !== null && !meetsFloor(agent.ledger.agentInfo.version, floor)) {
      return { kind: "placeholder", modelId: OUTDATED_MODEL, text: OUTDATED_TEXT };
    }
    const handle = await agent.createSession();
    const modelOption = handle.configOptions?.find((option) => option.id === "model");
    const aliases = (modelOption?.options ?? []).map((choice) => choice.value);
    if (aliases.length === 0) {
      return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
    }
    const models: DiscoveredModel[] = [];
    for (const alias of aliases) {
      try {
        await agent.setModel(alias);
      } catch {
        // An alias the runtime will not switch to cannot serve calls; skip it
        // rather than publishing a model that fails on first use.
        continue;
      }
      const thinking =
        agent.session.active?.configOptions?.find((option) => option.id === "thinking")
          ?.options?.map((choice) => choice.value) ?? [];
      models.push({ id: alias, thinking });
    }
    if (models.length === 0) {
      return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
    }
    const image = agent.ledger.raw.agentCapabilities?.promptCapabilities?.image === true;
    return { kind: "ok", models, image };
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
