/**
 * Terminal client methods: `terminal/create|output|wait_for_exit|kill|release`
 * (docs/architecture.md 7.6, 9.1; docs/acp-compatibility.md 3).
 *
 * No PTY is allocated: the command is spawned with an argument array and
 * `shell: false`, so agent text can never become shell syntax. The working
 * directory runs through the same project-root jail as fs. Each terminal keeps
 * a byte-capped output buffer, and shutdown kills every live terminal so no
 * child is orphaned when the agent asks us to release or the client closes.
 */

import { spawn, type ChildProcess } from "node:child_process";
import type {
  CreateTerminalRequest,
  CreateTerminalResponse,
  KillTerminalRequest,
  KillTerminalResponse,
  ReleaseTerminalRequest,
  ReleaseTerminalResponse,
  TerminalOutputRequest,
  TerminalOutputResponse,
  WaitForTerminalExitRequest,
  WaitForTerminalExitResponse,
} from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import type { Platform } from "../core/process.js";
import { buildChildEnv, killProcessTree, killProcessTreeSync } from "../process/index.js";
import {
  assertDirectoryInside,
  INVALID_PARAMS,
  RESOURCE_NOT_FOUND,
  type RootSet,
} from "./path-guard.js";

/** Internal retention cap per terminal; agent-requested limits are smaller. */
export const MAX_TERMINAL_BUFFER_BYTES = 256 * 1024;
const KILL_GRACE_MS = 500;

const SENSITIVE_ENV_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface TerminalHost {
  create(params: CreateTerminalRequest): Promise<CreateTerminalResponse>;
  output(params: TerminalOutputRequest): Promise<TerminalOutputResponse>;
  waitForExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse>;
  kill(params: KillTerminalRequest): Promise<KillTerminalResponse>;
  release(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse>;
  /** Kills every live terminal and invalidates all ids. */
  releaseAll(reason: string): Promise<void>;
  readonly count: number;
}

export interface TerminalHostOptions {
  readonly rootSet: RootSet;
  readonly platform?: Platform;
  readonly maxBufferBytes?: number;
  readonly killGraceMs?: number;
}

interface TerminalEntry {
  readonly terminalId: string;
  readonly command: string;
  readonly cwd: string;
  readonly createdAt: number;
  readonly child: ChildProcess;
  readonly pid: number;
  readonly outputByteLimit: number | null;
  readonly exit: Promise<void>;
  resolveExit(): void;
  buffer: string;
  bufferTruncated: boolean;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  spawnError: string | null;
}

export function createTerminalHost(options: TerminalHostOptions): TerminalHost {
  const platform = options.platform ?? currentPlatform();
  const maxBufferBytes = options.maxBufferBytes ?? MAX_TERMINAL_BUFFER_BYTES;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const terminals = new Map<string, TerminalEntry>();
  let counter = 0;

  const requireTerminal = (terminalId: string): TerminalEntry => {
    const entry = terminals.get(terminalId);
    if (entry === undefined) {
      throw new RequestError(RESOURCE_NOT_FOUND, `unknown terminal: ${terminalId}`);
    }
    return entry;
  };

  const sendSignal = async (entry: TerminalEntry, signal: NodeJS.Signals): Promise<void> => {
    if (entry.exited || entry.pid <= 1) return;
    await killProcessTree(entry.pid, platform, signal);
  };

  const killEntry = async (entry: TerminalEntry): Promise<void> => {
    if (entry.exited) return;
    await sendSignal(entry, "SIGTERM");
    if (await waitWithin(entry.exit, killGraceMs)) return;
    await sendSignal(entry, "SIGKILL");
    await waitWithin(entry.exit, killGraceMs);
  };

  return {
    get count(): number {
      return terminals.size;
    },

    async create(params: CreateTerminalRequest): Promise<CreateTerminalResponse> {
      const command = params.command;
      if (typeof command !== "string" || command.trim().length === 0 || command.includes("\0")) {
        throw new RequestError(INVALID_PARAMS, "command must be a non-empty string");
      }
      const args = [...(params.args ?? [])];
      for (const arg of args) {
        if (typeof arg !== "string" || arg.includes("\0")) {
          throw new RequestError(INVALID_PARAMS, "every terminal argument must be a string");
        }
      }

      const defaultCwd = options.rootSet.roots[0] ?? process.cwd();
      const requestedCwd = params.cwd ?? defaultCwd;
      const cwd = await assertDirectoryInside(options.rootSet, requestedCwd);

      const env = buildChildEnv(envOverrides(params.env), { platform });
      const outputByteLimit =
        typeof params.outputByteLimit === "number" && params.outputByteLimit > 0
          ? Math.floor(params.outputByteLimit)
          : null;

      counter += 1;
      const terminalId = `term-${counter}`;
      let resolveExit: () => void = () => undefined;
      const exit = new Promise<void>((resolvePromise) => {
        resolveExit = resolvePromise;
      });

      const child = spawn(command, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // No shell, ever: agent text stays in the arg array.
        shell: false,
        windowsHide: true,
        // posix: own process group so kill(-pid) reaches descendants.
        detached: platform !== "win32",
      });

      const entry: TerminalEntry = {
        terminalId,
        command,
        cwd,
        createdAt: Date.now(),
        child,
        pid: child.pid ?? -1,
        outputByteLimit,
        exit,
        resolveExit: () => {
          resolveExit();
        },
        buffer: "",
        bufferTruncated: false,
        exited: false,
        exitCode: null,
        exitSignal: null,
        spawnError: null,
      };

      const finalize = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (entry.exited) return;
        entry.exited = true;
        entry.exitCode = code;
        entry.exitSignal = signal;
        entry.resolveExit();
      };

      const append = (chunk: string): void => {
        if (chunk.length === 0) return;
        const next = entry.buffer + chunk;
        const capped = capBytesToTail(next, maxBufferBytes);
        entry.bufferTruncated ||= capped.length !== next.length;
        entry.buffer = capped;
      };

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        append(chunk);
      });
      child.stderr?.on("data", (chunk: string) => {
        append(chunk);
      });
      child.once("error", (error: Error) => {
        entry.spawnError = error.message;
        append(`\n[terminal error: ${error.message}]\n`);
        finalize(null, null);
      });
      child.once("exit", (code, signal) => {
        finalize(code, signal);
      });

      terminals.set(terminalId, entry);
      return { terminalId };
    },

    async output(params: TerminalOutputRequest): Promise<TerminalOutputResponse> {
      const entry = requireTerminal(params.terminalId);
      const limit = entry.outputByteLimit;
      const limited =
        limit === null ? entry.buffer : capBytesToTail(entry.buffer, limit);
      const truncated =
        entry.bufferTruncated ||
        limited.length !== entry.buffer.length ||
        entry.spawnError !== null;
      return {
        output: limited,
        truncated,
        ...(entry.exited
          ? { exitStatus: { exitCode: entry.exitCode, signal: entry.exitSignal } }
          : {}),
      };
    },

    async waitForExit(
      params: WaitForTerminalExitRequest,
    ): Promise<WaitForTerminalExitResponse> {
      const entry = requireTerminal(params.terminalId);
      const timeoutMs = readTimeoutMs(params);
      if (!entry.exited && timeoutMs !== null) {
        const finished = await waitWithin(entry.exit, timeoutMs);
        if (!finished) {
          throw new RequestError(
            RESOURCE_NOT_FOUND,
            `timed out after ${timeoutMs}ms waiting for terminal ${entry.terminalId}`,
          );
        }
      } else if (!entry.exited) {
        await entry.exit;
      }
      return { exitCode: entry.exitCode, signal: entry.exitSignal };
    },

    async kill(params: KillTerminalRequest): Promise<KillTerminalResponse> {
      const entry = requireTerminal(params.terminalId);
      await killEntry(entry);
      // The id stays valid after kill; only release invalidates it.
      return {};
    },

    async release(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse> {
      const entry = terminals.get(params.terminalId);
      // Release is idempotent: a second call for the same id is a no-op.
      if (entry === undefined) return {};
      terminals.delete(params.terminalId);
      await killEntry(entry);
      return {};
    },

    async releaseAll(_reason: string): Promise<void> {
      const entries = [...terminals.values()];
      terminals.clear();
      for (const entry of entries) {
        if (entry.exited) continue;
        if (entry.pid > 1) {
          killProcessTreeSync(entry.pid, platform, "SIGKILL");
        }
      }
      // Give the OS a moment to reap; the synchronous kill is the guarantee.
      await Promise.all(entries.map((entry) => waitWithin(entry.exit, 100)));
    },
  };
}

/** Reads the optional timeout the caller may attach to wait_for_exit. */
function readTimeoutMs(params: WaitForTerminalExitRequest): number | null {
  const candidate = (params as WaitForTerminalExitRequest & { timeoutMs?: unknown }).timeoutMs;
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) return null;
  return Math.floor(candidate);
}

function envOverrides(env: CreateTerminalRequest["env"]): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const variable of env ?? []) {
    if (typeof variable?.name !== "string" || typeof variable?.value !== "string") continue;
    if (!ENV_NAME_PATTERN.test(variable.name)) continue;
    // Never forward credential-shaped variables into an agent-controlled child.
    if (SENSITIVE_ENV_PATTERN.test(variable.name)) continue;
    overrides[variable.name] = variable.value;
  }
  return overrides;
}

/**
 * Keeps the most recent output within `maxBytes`, cutting only at a UTF-8
 * character boundary so the string stays valid.
 */
export function capBytesToTail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  // A UTF-8 continuation byte is 10xxxxxx; drop partial leading characters.
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString("utf8");
}

function waitWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      finish(false);
    }, Math.max(1, timeoutMs));
    timer.unref();
    void promise.then(
      () => {
        finish(true);
      },
      () => {
        finish(false);
      },
    );
  });
}

function currentPlatform(): Platform {
  if (process.platform === "win32") return "win32";
  if (process.platform === "darwin") return "darwin";
  return "linux";
}
