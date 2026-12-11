/**
 * opencode-vibe-provider: OpenCode v2 provider plugin that registers every
 * model the installed `vibe-acp` advertises (provider id `vibe-agent`) and
 * serves each model call through one ephemeral ACP session via the shared
 * facade (`opencode-acp-client/vibe`). Picking a Vibe model in OpenCode is
 * then all the user does: no delegation prompt, no per-model configuration.
 *
 * Registration, in order: reap guard, discovery (throwaway session/new, no
 * prompt), `ctx.provider.transform` (provider + models) plus a provider
 * reload, `ctx.aisdk.hook` ("sdk" supplies the language-model factory),
 * `ctx.session.hook` ("model.request" stamps the session directory the call
 * must run in; "compaction" answers host compaction deterministically with
 * no model call, src/compaction.ts; "title" answers title requests from
 * the cached Vibe title or the first user line, src/title.ts).
 * The cleanup disposes the registrations and then the guard.
 *
 * Global process handlers: exactly one (`installReapOnlyGuard`), removed in
 * the cleanup. No signal handlers, no exit-code mutation, no credential access.
 */

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  installReapOnlyGuard,
  type VibeAgent,
  type VibeCoreOptions,
} from "opencode-acp-client/vibe";
import { COMPACTION_FALLBACK, compactSummary } from "./compaction.js";
import { readPrices, type Price } from "./cost.js";
import { discoverModels, type Discovery } from "./discovery.js";
import {
  CWD_HEADER,
  VibeLanguageModel,
  type VibeModelDeps,
} from "./language-model.js";
import { outputLimitsFor } from "./limits.js";
import { Notifier } from "./notify.js";
import { taskCharsForContext } from "./prompt.js";
import { createProviderRpcHandlers, PROVIDER_RPC } from "./rpc.js";
import {
  catalogCachePath,
  readSettingsFile,
  resolveOptions,
  settingsPath,
} from "./settings.js";
import {
  GENERATION_HEADER,
  registerGeneration,
  retireGeneration,
} from "./router.js";
import { SessionRegistry } from "./sessions.js";
import { fallbackTitle } from "./title.js";
import { buildCatalog, PACKAGE_NAME, PROVIDER_ID, PROVIDER_PACKAGE } from "./publish.js";
import { createSemaphore } from "./semaphore.js";

const PLUGIN_ID = "opencode-vibe-provider";
const AGENT_HEADER = "x-vibe-agent-agent";

type AgentProcessManager = Parameters<typeof installReapOnlyGuard>[0];

export interface ProviderPluginDeps {
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly discover?: (deps: {
    readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
    readonly projectDir: string;
    readonly executablePath?: string;
    readonly agentArgs?: readonly string[];
    readonly cachePath?: string;
    readonly cacheKey?: string;
    readonly now?: () => number;
  }) => Promise<Discovery>;
  /** Directory discovery runs in; defaults to the server process cwd. */
  readonly projectDir?: string;
  /** Settings file override (tests); defaults to the config-dir file. */
  readonly settingsPath?: string;
  /** Catalogue cache override (tests). */
  readonly catalogCachePath?: string;
  /** Clock for cache TTL decisions (tests). */
  readonly now?: () => number;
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
      const notifier = new Notifier();
      const settingsFilePath = deps.settingsPath ?? settingsPath();
      const fileResult = readSettingsFile(settingsFilePath);
      const resolved = resolveOptions(ctx.options, fileResult.settings, settingsFilePath);
      const options = resolved.options;
      for (const warning of [...fileResult.warnings, ...resolved.warnings]) {
        notifier.warn(warning);
      }
      const semaphore = createSemaphore(options.concurrency);
      // Mistral prices filled by the provider transform below; read per bill.
      const prices = new Map<string, Price>();
      let rpcRegistration:
        | {
            dispose(): Promise<void>;
            events: { emit(name: string, payload: unknown): Promise<void> | void };
          }
        | undefined;
      const emitRpc = (name: string, payload: unknown): void => {
        try {
          void Promise.resolve(rpcRegistration?.events.emit(name, payload)).catch(
            () => undefined,
          );
        } catch {
          // A surface that went away costs the event, not the turn.
        }
      };
      notifier.setSink((level, message) => emitRpc("notice", { level, message }));
      // Filled by discovery below; read per call through the closure.
      const contextByModel = new Map<string, number>();

      const permissionSource: NonNullable<VibeModelDeps["permission"]> = {
        permission: {
          assert: (input) =>
            (ctx.permission.assert as (value: unknown) => Promise<void>)(input),
        },
      };
      const trackAgent = (agent: VibeAgent): (() => void) => {
        liveManagers.add(agent.processManager);
        return () => {
          liveManagers.delete(agent.processManager);
        };
      };
      // Persistent per-OpenCode-session Vibe sessions (Tier 2); the language
      // model falls back to ephemeral calls when no session id is present.
      const sessionsHolder: { current?: SessionRegistry } = {};
      const sessions = new SessionRegistry({
        ...(createAgent === undefined ? {} : { createAgent }),
        ...(options.binary === undefined ? {} : { executablePath: options.binary }),
        ...(options.args === undefined ? {} : { agentArgs: options.args }),
        permission: permissionSource,
        trackAgent,
        getPrice: (modelId) => prices.get(modelId),
        onCost: (sessionID, usd) => emitRpc("cost", { sessionID, usd }),
        // A later Vibe title replaces the host title only while the host
        // still shows a title this plugin owns; a user rename wins forever.
        onVibeTitle: async (sessionID, title) => {
          const registry = sessionsHolder.current;
          if (registry === undefined) return;
          const located = (await (ctx.session.get as (input: unknown) => Promise<unknown>)({
            sessionID,
          })) as { readonly title?: unknown } | null;
          const current =
            typeof located?.title === "string" ? located.title : undefined;
          if (current === undefined) return;
          if (!registry.ownsTitle(sessionID, current)) {
            registry.clearClaimedTitle(sessionID);
            return;
          }
          await (ctx.session.update as (input: unknown) => Promise<void>)({
            sessionID,
            title,
          });
          registry.adoptTitle(sessionID, title);
        },
        ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      });
      sessionsHolder.current = sessions;
      // Generation routing (R9): a cached language model from a previous
      // activation resolves the live registry per request by this id.
      const generation = randomUUID();
      registerGeneration(generation, sessions);

      const modelDeps: VibeModelDeps = {
        semaphore,
        permission: permissionSource,
        sessions,
        ...(createAgent === undefined ? {} : { createAgent }),
        ...(options.binary === undefined ? {} : { executablePath: options.binary }),
        ...(options.args === undefined ? {} : { agentArgs: options.args }),
        trackAgent,
        taskCharsForModel: (modelId) =>
          taskCharsForContext(contextByModel.get(modelId)),
      };

      const discovery = await discover({
        projectDir,
        ...(createAgent === undefined ? {} : { createAgent }),
        ...(options.binary === undefined ? {} : { executablePath: options.binary }),
        ...(options.args === undefined ? {} : { agentArgs: options.args }),
        ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
        cachePath: deps.catalogCachePath ?? catalogCachePath(),
        cacheKey: options.binary ?? "path-default",
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
      if (discovery.kind === "ok") {
        for (const model of discovery.models) {
          if (model.context !== undefined) contextByModel.set(model.id, model.context);
        }
        // thinkingByModel entries naming models this catalogue does not
        // carry are reported once and otherwise inert.
        for (const modelId of Object.keys(options.thinkingByModel ?? {})) {
          if (!discovery.models.some((model) => model.id === modelId)) {
            notifier.warn(
              `thinkingByModel names unknown model "${modelId}"; the entry is ignored`,
            );
          }
        }
      }

      const thinkingWarned = new Set<string>();
      const thinkingFor = (
        modelId: string,
        levels: readonly string[],
      ): string | null | undefined => {
        const wanted = options.thinkingByModel?.[modelId] ?? options.thinking;
        if (wanted === undefined) return undefined;
        if (wanted === null) return null;
        if (levels.includes(wanted)) return wanted;
        if (!thinkingWarned.has(modelId)) {
          thinkingWarned.add(modelId);
          notifier.warn(
            `thinking level "${wanted}" is not advertised for model "${modelId}"; its strongest level is used`,
          );
        }
        return undefined;
      };

      const providerRegistration = await ctx.provider.transform((editor) => {
        const mistral = editor.get("mistral");
        const mistralModels = mistral?.models as
          | ReadonlyMap<string, unknown>
          | undefined;
        for (const [id, price] of readPrices(mistralModels)) prices.set(id, price);
        const catalog = buildCatalog(discovery, {
          ...(discovery.kind !== "ok" || mistralModels === undefined
            ? {}
            : { outputLimits: outputLimitsFor(discovery.models, mistralModels) }),
          thinkingFor,
        });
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
      // Diagnostics RPC (R18): best effort - a refused registration costs
      // the toast channel, never activation (notices still reach stderr/file).
      try {
        const rpc = (ctx as { rpc?: { register?: unknown } }).rpc;
        if (typeof rpc?.register === "function") {
          rpcRegistration = (await (
            rpc.register as (
              definition: unknown,
              handlers: unknown,
            ) => Promise<typeof rpcRegistration>
          )(PROVIDER_RPC, createProviderRpcHandlers({
            notifier,
            costFor: (sessionID) => sessions.costFor(sessionID),
          }))) as typeof rpcRegistration;
        }
      } catch {
        rpcRegistration = undefined;
      }

      const sessionRegistration = await ctx.session.hook(
        "model.request",
        async (event) => {
          event.headers[CWD_HEADER] = await resolveSessionCwd(ctx, event.sessionID);
          event.headers[AGENT_HEADER] = String(event.agent);
          event.headers[GENERATION_HEADER] = generation;
        },
        { providerID: PROVIDER_ID },
      );
      // Host compaction is answered deterministically from the request (no
      // model call); the registry also observes what the checkpoint covered
      // so the next turn can mirror it into the persistent Vibe session.
      const compactionRegistration = await ctx.session.hook(
        "compaction",
        (event) => {
          try {
            sessions.observeCompaction(String(event.sessionID), event.messages);
          } catch {
            // Observation is best effort; the summary below still answers.
          }
          try {
            event.result = { summary: compactSummary(event.messages) };
          } catch {
            event.result = { summary: COMPACTION_FALLBACK };
          }
        },
        { providerID: PROVIDER_ID },
      );

      // Title requests are answered without a model call: Vibe's cached
      // session title when it has arrived, else the first user line. The
      // answer is claimed so a later Vibe title can still be adopted while
      // the host shows it (see onVibeTitle above).
      const titleRegistration = await ctx.session.hook(
        "title",
        (event) => {
          const sessionID = String(event.sessionID);
          let answer: string;
          try {
            answer = sessions.titleFor(sessionID) ?? fallbackTitle(event.messages);
          } catch {
            answer = "Vibe session";
          }
          event.result = answer;
          sessions.claimTitle(sessionID, answer);
        },
        { providerID: PROVIDER_ID },
      );

      // Deleted OpenCode sessions retire their Vibe session immediately.
      let stopped = false;
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ types: ["session.deleted"] })) {
            if (stopped) break;
            const id = deletedSessionID(event);
            if (id !== null) {
              void sessions.disposeSession(id).catch(() => undefined);
            }
          }
        } catch {
          // Event stream unavailable: idle retirement still bounds sessions.
        }
      })();

      return async () => {
        stopped = true;
        await rpcRegistration?.dispose().catch(() => undefined);
        await titleRegistration.dispose();
        await compactionRegistration.dispose();
        await sessionRegistration.dispose();
        await sdkRegistration.dispose();
        await providerRegistration.dispose();
        retireGeneration(generation, sessions);
        await sessions.disposeAll();
        detachGuard();
      };
    },
  });
}

export default createProviderPlugin();


/** Session id of a session.deleted event payload, wherever the host puts it. */
function deletedSessionID(event: unknown): string | null {
  if (typeof event !== "object" || event === null) return null;
  const record = event as Record<string, unknown>;
  const candidates = [
    record["sessionID"],
    record["sessionId"],
    (record["properties"] as Record<string, unknown> | null)?.["sessionID"],
    (record["properties"] as Record<string, unknown> | null)?.["sessionId"],
    (record["data"] as Record<string, unknown> | null)?.["sessionID"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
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
