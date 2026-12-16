/**
 * TUI entrypoint (Wave 4, v0.4.0): lightweight toast notifications only.
 *
 * The host loads this module through `exports["./tui"]` in its TUI process.
 * It stays pure Node ESM (no UI framework or Bun-only imports): the entry
 * isolates startup health checks from the server plugin, shows at most one
 * startup toast, and relays server-side provider warnings over the existing
 * provider RPC notice channel once per notice.
 *
 * Startup checks cover missing/outdated `vibe-acp` (via the shared
 * non-billable discovery) and ignored `vibe-agent.json` entries. Server
 * warnings that belong to those checks are suppressed during relay so a
 * startup problem is never toasted twice.
 */

import { homedir } from "node:os";
import {
  discoverModels,
  NOT_INSTALLED_MODEL,
  type Discovery,
  type DiscoveryDeps,
} from "./discovery.js";
import { PROVIDER_RPC } from "./rpc.js";
import {
  catalogCachePath,
  readSettingsFile,
  resolveOptions,
  settingsPath,
} from "./settings.js";

export const TUI_PLUGIN_ID = "opencode-vibe-provider.tui";
export const TOAST_TITLE = "Vibe Agent";

type ToastVariant = "info" | "success" | "warning" | "error";

interface ToastOptions {
  readonly title?: string;
  readonly message: string;
  readonly variant?: ToastVariant;
  readonly duration?: number;
  readonly sessionID?: string;
}

interface TuiContextLike {
  readonly options?: unknown;
  readonly location?: { readonly directory?: unknown } | undefined;
  readonly client?: unknown;
  readonly data?: unknown;
  readonly ui?:
    | {
        readonly toast?: {
          show(options: ToastOptions): void;
        };
      }
    | undefined;
}

export interface TuiPluginDeps {
  /** Settings file override (tests); defaults to the config-dir file. */
  readonly settingsPath?: string;
  /** Catalogue cache override (tests). */
  readonly catalogCachePath?: string;
  /** Discovery override (tests); defaults to the shared non-billable discovery. */
  readonly discover?: (deps: DiscoveryDeps) => Promise<Discovery>;
  /** Project directory discovery runs in; defaults to ctx.location or cwd. */
  readonly projectDir?: string;
  /** Environment override for config paths (tests). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Home override for config paths (tests). */
  readonly home?: string;
  /** Clock for cache TTL decisions (tests). */
  readonly now?: () => number;
}

interface Notice {
  readonly level: "info" | "warning" | "error";
  readonly message: string;
}

interface RpcSurface {
  readonly pending?: (input?: unknown) => Promise<unknown> | unknown;
  readonly events?: {
    readonly on?: (
      name: string,
      handler: (payload: unknown) => void,
    ) => (() => void) | void;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function showToast(ctx: TuiContextLike, options: ToastOptions): void {
  try {
    ctx.ui?.toast?.show(options);
  } catch {
    // Losing the toast surface never breaks the TUI plugin.
  }
}

function normalizeNotice(payload: unknown): Notice | undefined {
  const outer = isRecord(payload) ? payload : undefined;
  const inner =
    outer !== undefined && isRecord(outer["data"]) ? outer["data"] : outer;
  if (inner === undefined) return undefined;
  const message = inner["message"];
  if (typeof message !== "string" || message.length === 0) return undefined;
  const rawLevel = inner["level"];
  const level: Notice["level"] =
    rawLevel === "error" || rawLevel === "warning" || rawLevel === "info"
      ? rawLevel
      : "warning";
  return { level, message: message.slice(0, 2000) };
}

function configWarningMessage(warnings: readonly string[], file: string): string {
  const shown = warnings.slice(0, 6);
  const more = warnings.length > shown.length ? ` (+${warnings.length - shown.length} more)` : "";
  return (
    `Fix or remove the ignored entries in ${file} (vibe-agent.json), then restart OpenCode: ` +
    `${shown.join("; ")}${more}`
  );
}

/**
 * Startup-owned warnings are reported by the TUI's own startup check, not
 * relayed again from the server's notice replay. Keep this narrow: spend and
 * bridge warnings must still come through the relay.
 */
function isStartupOwnedNotice(message: string, known: ReadonlySet<string>): boolean {
  if (known.has(message)) return true;
  if (
    /(?:unknown key "[^"]*" is ignored|is too large and is ignored|is not valid JSON and is ignored|must hold a JSON object and is ignored|could not be read; all its settings are ignored|" must be .* and is ignored|plugin option "[^"]*" is ignored; set it in)/i.test(
      message,
    )
  ) {
    return true;
  }
  if (
    message.includes("uv tool install mistral-vibe") ||
    message.includes("uv tool upgrade mistral-vibe") ||
    /(?:vibe-acp|Mistral Vibe).*?(?:was not found|could not start|older than the minimum supported version)/i.test(
      message,
    )
  ) {
    return true;
  }
  return false;
}

function rpcSurfaceOf(ctx: TuiContextLike): RpcSurface | undefined {
  const client = isRecord(ctx.client) ? ctx.client : undefined;
  const raw = client?.["rpc"];
  if (raw === undefined) return undefined;
  try {
    const value =
      typeof raw === "function"
        ? (raw as (definition: unknown) => unknown)(PROVIDER_RPC)
        : raw;
    return isRecord(value) ? (value as unknown as RpcSurface) : undefined;
  } catch {
    return undefined;
  }
}

function dataSubscriptionOf(
  ctx: TuiContextLike,
  handler: (payload: unknown) => void,
): (() => void) | undefined {
  const data = isRecord(ctx.data) ? ctx.data : undefined;
  const on = data?.["on"];
  if (typeof on !== "function") return undefined;
  try {
    const off = (on as (type: string, callback: (event: unknown) => void) => unknown)(
      `rpc.${PROVIDER_RPC.id}.notice`,
      handler,
    );
    return typeof off === "function" ? (off as () => void) : undefined;
  } catch {
    return undefined;
  }
}

export function createTuiPlugin(deps: TuiPluginDeps = {}) {
  return {
    id: TUI_PLUGIN_ID,
    async setup(ctx: TuiContextLike) {
      const env = deps.env ?? process.env;
      const home = deps.home ?? homedir();
      const file = deps.settingsPath ?? settingsPath(env, home);
      const fileResult = readSettingsFile(file);
      const resolved = resolveOptions(ctx.options, fileResult.settings, file);
      const configWarnings = [...fileResult.warnings, ...resolved.warnings];
      const options = resolved.options;
      const projectDir =
        deps.projectDir ??
        (typeof ctx.location?.directory === "string"
          ? ctx.location.directory
          : process.cwd());

      let discovery: Discovery;
      try {
        const discover = deps.discover ?? discoverModels;
        discovery = await discover({
          projectDir,
          ...(options.binary === undefined ? {} : { executablePath: options.binary }),
          ...(options.args === undefined ? {} : { agentArgs: options.args }),
          ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
          cachePath: deps.catalogCachePath ?? catalogCachePath(env, home),
          cacheKey: options.binary ?? "path-default",
          ...(deps.now === undefined ? {} : { now: deps.now }),
        });
      } catch (error) {
        discovery = {
          kind: "placeholder",
          modelId: NOT_INSTALLED_MODEL,
          text:
            `Mistral Vibe (vibe-acp) could not be started (${errorText(error)}). Install it with ` +
            "`uv tool install mistral-vibe`, sign in once with `vibe --setup`, then restart OpenCode.",
        };
      }

      const configText =
        configWarnings.length > 0 ? configWarningMessage(configWarnings, file) : undefined;
      if (discovery.kind === "placeholder") {
        const missing = discovery.modelId === NOT_INSTALLED_MODEL;
        showToast(ctx, {
          title: TOAST_TITLE,
          message:
            configText === undefined ? discovery.text : `${discovery.text}\n${configText}`,
          variant: missing ? "error" : "warning",
        });
      } else if (configText !== undefined) {
        showToast(ctx, {
          title: TOAST_TITLE,
          message: configText,
          variant: "warning",
        });
      }

      const startupWarnings = new Set<string>(configWarnings);
      if (discovery.kind === "placeholder") startupWarnings.add(discovery.text);
      const shown = new Set<string>();
      let disposed = false;

      const relay = (payload: unknown): void => {
        if (disposed) return;
        const notice = normalizeNotice(payload);
        if (notice === undefined) return;
        if (isStartupOwnedNotice(notice.message, startupWarnings)) return;
        const key = `${notice.level}\u0000${notice.message}`;
        if (shown.has(key)) return;
        shown.add(key);
        showToast(ctx, {
          title: TOAST_TITLE,
          message: notice.message,
          variant: notice.level,
        });
      };

      let unsubscribe: (() => void) | undefined;
      const rpc = rpcSurfaceOf(ctx);
      try {
        if (rpc?.events !== undefined && typeof rpc.events.on === "function") {
          const off = rpc.events.on("notice", relay);
          if (typeof off === "function") unsubscribe = off;
        } else {
          unsubscribe = dataSubscriptionOf(ctx, relay);
        }
        if (typeof rpc?.pending === "function") {
          try {
            const answer = await rpc.pending({});
            const notices = isRecord(answer) && Array.isArray(answer["notices"])
              ? answer["notices"]
              : [];
            for (const notice of notices) relay(notice);
          } catch {
            // The server may not have registered the RPC yet; live events still work.
          }
        }
      } catch {
        // Relay is best-effort; startup checks already ran.
      }

      return async () => {
        disposed = true;
        try {
          unsubscribe?.();
        } catch {
          // Cleanup never throws into the host.
        }
      };
    },
  };
}

export default createTuiPlugin();
