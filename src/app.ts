/**
 * Composition root for both modes (docs/architecture.md 7.10, 4.1, 4.6).
 *
 * Builds the ACP agent graph through the shared facade (src/vibe) and adds the
 * renderer on top: `createVibeAgent` owns the process manager, ACP client,
 * session manager, state store and permission manager; this file only decides
 * when the renderer starts and how the app is torn down:
 *
 *   agent.dispose() (permissions cancel-all -> session close -> ACP close ->
 *   process shutdown ladder) -> connection state -> logger flush.
 *
 * Ink is imported lazily so headless and plain runs never touch raw mode.
 */

import { createElement } from "react";
import { CLIENT_NAME, type AcpClient } from "./acp/index.js";
import type { ActivitySource, AppRootProps } from "./cli/app-root.js";
import type { AppConfig } from "./core/config.js";
import type { TuiMode } from "./config/schema.js";
import { isAppError } from "./core/errors.js";
import type { Logger } from "./core/logging.js";
import type { Unsubscribe } from "./core/types.js";
import { NULL_LOGGER } from "./logging/index.js";
import type { PermissionManager } from "./permissions/index.js";
import type { ProcessManager } from "./process/index.js";
import type { PromptResult, SessionManager } from "./session/index.js";
import type { StateStore } from "./state/index.js";
import {
  detectAnsiSupport,
  isTTY,
  plainStatusLines,
  writePlainState,
} from "./tui/shell/plain.js";
import { APP_NAME, TUI_RENDER_OPTIONS } from "./tui/types.js";
import { createVibeAgent, type VibeAgent } from "./vibe/index.js";

export type RenderMode = "auto" | "ink" | "plain" | "none";

/** Renderer actually started after capability detection. */
export type EffectiveRenderMode = "ink" | "plain" | "none";

export interface RenderCapabilities {
  readonly stdoutTTY: boolean;
  readonly stdinTTY: boolean;
  /** Result of `detectAnsiSupport` for stdout. */
  readonly ansiSupported: boolean;
}

/**
 * Pure renderer choice.
 *
 * `auto` needs both streams to be terminals and a console that honours ANSI
 * erase/cursor sequences; otherwise ink's redraw degrades into appended full
 * frames (docs/debug/20261124-windows-tui.md B1), so plain lines win. Forced
 * modes are honoured as-is: the user may know better than the detection.
 */
export function selectRenderMode(
  requested: RenderMode,
  capabilities: RenderCapabilities,
): EffectiveRenderMode {
  if (requested === "none") return "none";
  if (requested === "plain") return "plain";
  if (requested === "ink") return "ink";
  if (!capabilities.stdoutTTY || !capabilities.stdinTTY) return "plain";
  return capabilities.ansiSupported ? "ink" : "plain";
}

export interface ComposeAppDeps {
  /** Absolute project directory (already realpath-resolved by the CLI). */
  readonly projectDir: string;
  /** Runtime config; `tuiMode` carries the renderer preference from config. */
  readonly config: AppConfig & { readonly tuiMode?: TuiMode };
  readonly version: string;
  /** Config/flag/env executable; omitted means discover the default. */
  readonly executablePath?: string;
  /** Literal agent argv (config extraArgs plus CLI `--` args). */
  readonly args?: readonly string[];
  readonly logger?: Logger;
  /**
   * Accepted for source compatibility only: the facade (src/vibe) now owns the
   * per-instance process manager, so this value is not used.
   */
  readonly processManager?: ProcessManager;
  /**
   * `auto` renders Ink only on a real terminal and falls back to plain lines
   * otherwise; `none` renders nothing (tests observe the store directly).
   */
  readonly render?: RenderMode;
  readonly stdin?: NodeJS.ReadStream;
  readonly stdout?: NodeJS.WriteStream;
  readonly spawnEnv?: Readonly<Record<string, string | undefined>>;
}

/** What a started app exposes; tests drive prompts through `submit`. */
export interface AppRuntime {
  readonly projectDir: string;
  readonly executablePath: string;
  readonly pid: number;
  readonly processManager: ProcessManager;
  readonly store: StateStore;
  readonly session: SessionManager;
  readonly client: AcpClient;
  readonly permissions: PermissionManager;
  /** Resolves when the user quits or the agent connection is lost. */
  readonly done: Promise<void>;
  submit(text: string): Promise<PromptResult | null>;
  cancel(): void;
  quit(): void;
}

export interface ComposedApp {
  start(): Promise<AppRuntime>;
  stop(reason?: string): Promise<void>;
}

interface InkInstance {
  unmount(): void;
}

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createDeferred(): Deferred {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  promise.catch(() => undefined);
  return {
    promise,
    resolve: () => {
      resolveFn();
    },
  };
}

export function composeApp(deps: ComposeAppDeps): ComposedApp {
  const logger = deps.logger ?? NULL_LOGGER;
  const config = deps.config;
  const done = createDeferred();

  const activityListeners = new Set<() => void>();
  let prompting = false;
  let started = false;
  let disposed = false;
  let agent: VibeAgent | null = null;
  let startPromise: Promise<AppRuntime> | null = null;
  let stopPromise: Promise<void> | null = null;
  let plainUnsubscribe: Unsubscribe | null = null;
  let plainRender: (() => void) | null = null;
  let inkInstance: InkInstance | null = null;

  const activity: ActivitySource = {
    subscribe: (listener) => {
      activityListeners.add(listener);
      return (): void => {
        activityListeners.delete(listener);
      };
    },
    isPrompting: () => prompting,
  };

  const setPrompting = (value: boolean): void => {
    if (prompting === value) return;
    prompting = value;
    for (const listener of [...activityListeners]) {
      try {
        listener();
      } catch {
        // A broken renderer subscriber must not break the prompt path.
      }
    }
    plainRender?.();
  };

  const requireAgent = (): VibeAgent => {
    if (agent === null) throw new Error("app has not started");
    return agent;
  };

  const submit = async (text: string): Promise<PromptResult | null> => {
    const active = agent;
    if (!started || active === null) {
      logger.warn("prompt ignored: the app has no active session");
      return null;
    }
    if (text.trim().length === 0) return null;
    if (prompting) {
      logger.warn("prompt ignored: a turn is already in flight");
      return null;
    }
    setPrompting(true);
    try {
      return await active.runTask(text);
    } catch (error) {
      logger.error("prompt failed", { reason: messageOf(error) });
      return null;
    } finally {
      setPrompting(false);
    }
  };

  const cancel = (): void => {
    agent?.cancel();
  };

  const quit = (): void => {
    done.resolve();
    void stop("user-quit").catch((error: unknown) => {
      logger.error("shutdown failed", { reason: messageOf(error) });
    });
  };

  const runtime: AppRuntime = {
    get projectDir(): string {
      return deps.projectDir;
    },
    get executablePath(): string {
      return requireAgent().executablePath;
    },
    get pid(): number {
      return agent?.pid ?? -1;
    },
    get processManager(): ProcessManager {
      return requireAgent().processManager;
    },
    get store(): StateStore {
      return requireAgent().store;
    },
    get session(): SessionManager {
      return requireAgent().session;
    },
    get client(): AcpClient {
      return requireAgent().client;
    },
    get permissions(): PermissionManager {
      return requireAgent().permissions;
    },
    done: done.promise,
    submit,
    cancel,
    quit,
  };

  function startRenderer(active: VibeAgent): void {
    const stdout = deps.stdout ?? process.stdout;
    const stdin = deps.stdin ?? process.stdin;
    const ansiSupported = detectAnsiSupport({ isTTY: isTTY(stdout) });
    const mode = selectRenderMode(deps.render ?? deps.config.tuiMode ?? "auto", {
      stdoutTTY: isTTY(stdout),
      stdinTTY: isTTY(stdin),
      ansiSupported,
    });
    if (mode === "none") return;
    if (mode === "ink") {
      if (!ansiSupported) {
        logger.warn("ink renderer forced on a console without ANSI support; frames may repeat", {
          platform: process.platform,
        });
      }
      void startInk(stdout, stdin, active);
      return;
    }
    startPlain(stdout, active);
  }

  function startPlain(stdout: NodeJS.WriteStream, active: VibeAgent): void {
    if (plainUnsubscribe !== null) return;
    const store = active.store;
    let lastKey: string | null = null;
    const render = (): void => {
      const state = store.getState();
      const options = { appName: APP_NAME, version: deps.version, prompting };
      const key = plainStatusLines(state, options).join("\n");
      if (key === lastKey) return;
      lastKey = key;
      writePlainState(
        state,
        (line: string) => {
          stdout.write(`${line}\n`);
        },
        options,
      );
    };
    plainRender = render;
    plainUnsubscribe = store.subscribe(render);
    render();
  }

  async function startInk(
    stdout: NodeJS.WriteStream,
    stdin: NodeJS.ReadStream,
    active: VibeAgent,
  ): Promise<void> {
    try {
      const [{ render }, { AppRoot }] = await Promise.all([
        import("ink"),
        import("./cli/app-root.js"),
      ]);
      if (disposed) return;
      const props: AppRootProps = {
        store: active.store,
        permissions: active.permissions,
        activity,
        appName: APP_NAME,
        version: deps.version,
        onSubmit: (text: string) => {
          void submit(text);
        },
        onCancelTurn: cancel,
        onQuit: quit,
      };
      inkInstance = render(createElement(AppRoot, props), {
        stdout,
        stdin,
        exitOnCtrlC: TUI_RENDER_OPTIONS.exitOnCtrlC,
        incrementalRendering: TUI_RENDER_OPTIONS.incrementalRendering,
      });
    } catch (error) {
      logger.error("ink renderer failed to start; falling back to plain output", {
        reason: messageOf(error),
      });
      if (!disposed) startPlain(stdout, active);
    }
  }

  function stopRenderer(): void {
    disposed = true;
    if (plainUnsubscribe !== null) {
      plainUnsubscribe();
      plainUnsubscribe = null;
    }
    plainRender = null;
    if (inkInstance !== null) {
      try {
        inkInstance.unmount();
      } catch {
        // Unmounting an already-detached instance is harmless.
      }
      inkInstance = null;
    }
  }

  async function runStop(reason: string): Promise<void> {
    stopRenderer();
    setPrompting(false);

    const active = agent;
    if (active !== null) {
      try {
        await active.dispose();
      } catch (error) {
        logger.warn("agent teardown failed", { reason: messageOf(error) });
      }
      active.store.setConnection("closed", reason);
    }

    try {
      await logger.flush();
    } catch {
      // Flushing diagnostics must never block shutdown.
    }
  }

  function stop(reason = "stop"): Promise<void> {
    stopPromise ??= runStop(reason);
    return stopPromise;
  }

  async function runStart(): Promise<AppRuntime> {
    if (disposed) throw new Error("app has already been stopped");
    try {
      const created = await createVibeAgent({
        projectDir: deps.projectDir,
        ...(deps.executablePath === undefined
          ? {}
          : { executablePath: deps.executablePath }),
        args: [...(deps.args ?? [])],
        env: deps.spawnEnv ?? {},
        clientInfo: { name: CLIENT_NAME, version: deps.version },
        logger,
        config: {
          startupTimeoutMs: config.startupTimeoutMs,
          requestTimeoutMs: config.requestTimeoutMs,
          permissionPolicy: config.permissionPolicy,
        },
        onDisconnect: (event) => {
          if (event.intentional) return;
          done.resolve();
        },
      });
      agent = created;
      await created.createSession();
      started = true;
      startRenderer(created);
      return runtime;
    } catch (error) {
      agent?.store.setConnection(
        "failed",
        isAppError(error) ? error.message : messageOf(error),
      );
      await stop("startup-failed").catch(() => undefined);
      throw error;
    }
  }

  return {
    start: () => {
      startPromise ??= runStart();
      return startPromise;
    },
    stop: (reason?: string) => stop(reason),
  };
}
