/**
 * opencode-vibe-provider: OpenCode v2 provider plugin that registers every
 * model the installed `vibe-acp` advertises (provider id `vibe-agent`) and
 * serves each model call through one ephemeral ACP session via the shared
 * facade (`opencode-acp-client/vibe`). Picking a Vibe model in OpenCode is
 * then all the user does: no delegation prompt, no per-model configuration.
 *
 * Registration, in order: reap guard, discovery (throwaway session/new, no
 * prompt), `ctx.provider.transform` (provider + models), `ctx.aisdk.hook`
 * ("sdk" supplies the language-model factory), `ctx.session.hook`
 * ("model.request" stamps the session directory the call must run in).
 * The cleanup disposes the registrations and then the guard.
 *
 * Global process handlers: exactly one (`installReapOnlyGuard`), removed in
 * the cleanup. No signal handlers, no exit-code mutation, no credential access.
 */

import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  installReapOnlyGuard,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import { discoverModels, type Discovery } from "./discovery.js";
import {
  CWD_HEADER,
  VibeLanguageModel,
  type VibeModelDeps,
} from "./language-model.js";
import { buildCatalog, PACKAGE_NAME, PROVIDER_ID, PROVIDER_PACKAGE } from "./publish.js";
import { createSemaphore } from "./semaphore.js";

const PLUGIN_ID = "opencode-vibe-provider";
const DEFAULT_CONCURRENCY = 2;
const AGENT_HEADER = "x-vibe-agent-agent";

type AgentProcessManager = Parameters<typeof installReapOnlyGuard>[0];

export interface ProviderPluginDeps {
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly discover?: (deps: {
    readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
    readonly projectDir: string;
    readonly executablePath?: string;
    readonly agentArgs?: readonly string[];
  }) => Promise<Discovery>;
  /** Directory discovery runs in; defaults to the server process cwd. */
  readonly projectDir?: string;
}

function createReapTarget(live: Set<AgentProcessManager>): AgentProcessManager {
  return {
    killAllSync: (): number => {
      let killed = 0;
      for (const manager of live) killed += manager.killAllSync();
      return killed;
    },
  } as unknown as AgentProcessManager;
}

export function createProviderPlugin(deps: ProviderPluginDeps = {}) {
  const createAgent = deps.createAgent;
  const discover = deps.discover ?? discoverModels;
  const projectDir = deps.projectDir ?? process.cwd();

  return Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
      const liveManagers = new Set<AgentProcessManager>();
      const detachGuard = installReapOnlyGuard(createReapTarget(liveManagers));
      const options = readOptions(ctx.options);
      const semaphore = createSemaphore(options.concurrency);

      const modelDeps: VibeModelDeps = {
        semaphore,
        permission: {
          permission: {
            assert: (input) =>
              (ctx.permission.assert as (value: unknown) => Promise<void>)(input),
          },
        },
        ...(createAgent === undefined ? {} : { createAgent }),
        ...(options.binary === undefined ? {} : { executablePath: options.binary }),
        ...(options.args === undefined ? {} : { agentArgs: options.args }),
        trackAgent: (agent) => {
          liveManagers.add(agent.processManager);
          return () => {
            liveManagers.delete(agent.processManager);
          };
        },
      };

      const catalog = buildCatalog(
        await discover({
          projectDir,
          ...(createAgent === undefined ? {} : { createAgent }),
          ...(options.binary === undefined ? {} : { executablePath: options.binary }),
          ...(options.args === undefined ? {} : { agentArgs: options.args }),
          ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
        }),
      );

      const providerRegistration = await ctx.provider.transform((editor) => {
        editor.add({ info: catalog.info, models: [...catalog.models] });
      });
      // The provider table is snapshotted before plugin transforms run;
      // reload republishes it with the added provider (the reference
      // provider app reloads the same way after a catalogue change).
      await ctx.provider.reload?.().catch(() => undefined);
      const sdkRegistration = await ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.package !== PACKAGE_NAME && event.package !== PROVIDER_PACKAGE) return;
          event.sdk = {
            languageModel: (modelID: string) => new VibeLanguageModel(modelID, modelDeps),
          };
        },
        { providerID: PROVIDER_ID },
      );
      const sessionRegistration = await ctx.session.hook(
        "model.request",
        async (event) => {
          event.headers[CWD_HEADER] = await resolveSessionCwd(ctx, event.sessionID);
          event.headers[AGENT_HEADER] = String(event.agent);
        },
        { providerID: PROVIDER_ID },
      );

      return async () => {
        await sessionRegistration.dispose();
        await sdkRegistration.dispose();
        await providerRegistration.dispose();
        detachGuard();
      };
    },
  });
}

export default createProviderPlugin();

interface ProviderOptions {
  readonly binary?: string;
  readonly args?: readonly string[];
  /** Runtime floor override; null disables the check. Absent = default floor. */
  readonly minVersion?: string | null;
  readonly concurrency: number;
}

function readOptions(raw: unknown): ProviderOptions {
  const record =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const binary = record["binary"];
  const args = record["args"];
  const concurrency = record["concurrency"];
  const minVersion = record["minVersion"];
  return {
    ...(typeof binary === "string" && isAbsolute(binary) && isExistingFile(binary)
      ? { binary }
      : {}),
    ...(Array.isArray(args) && args.every((arg) => typeof arg === "string")
      ? { args: [...args] }
      : {}),
    ...(minVersion === null || typeof minVersion === "string" ? { minVersion } : {}),
    concurrency:
      typeof concurrency === "number" && Number.isInteger(concurrency) && concurrency >= 1
        ? concurrency
        : DEFAULT_CONCURRENCY,
  };
}

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

async function resolveSessionCwd(
  ctx: {
    readonly session: {
      get(input: { readonly sessionID: string }): Promise<unknown>;
    };
  },
  sessionID: string,
): Promise<string> {
  try {
    const located = (await ctx.session.get({ sessionID })) as {
      location?: { directory?: unknown };
    };
    const directory = located.location?.directory;
    if (typeof directory === "string" && isAbsolute(directory) && isExistingDir(directory)) {
      return directory;
    }
  } catch {
    // Fall through to the server cwd (the directory the TUI opened).
  }
  return process.cwd();
}

function isExistingDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
