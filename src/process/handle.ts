/**
 * One spawned agent process: pipes, stderr capture, crash detection, shutdown
 * ladder and orphan check (docs/architecture.md 7.1, 9.2).
 *
 * stdout is protocol-only: this class never writes to it and never consumes it
 * before the caller does (readiness is observed with a non-destructive
 * `readable` event). stdin is closed as the first, cross-platform shutdown
 * signal; SIGTERM/SIGKILL to the process group follow.
 */

import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { AppError, ConnectionClosedError, StartupTimeoutError } from "../core/errors.js";
import type { Logger } from "../core/logging.js";
import type {
  ExitInfo,
  Platform,
  ProcessHandle,
  ShutdownOptions,
  ShutdownReport,
} from "../core/process.js";
import type { Unsubscribe } from "../core/types.js";
import { isProcessAlive, isProcessGroupAlive, killProcessTree } from "./kill.js";
import { StderrCapture } from "./stderr.js";

/** A ChildProcess spawned with `stdio: ["pipe","pipe","pipe"]`. */
export type PipedChildProcess = ChildProcess & {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
};

/** Validates the pipe invariant so the rest of the class needs no null checks. */
export function assertPipedChild(child: ChildProcess): asserts child is PipedChildProcess {
  if (child.stdin === null || child.stdout === null || child.stderr === null) {
    throw new AppError({
      code: "internal",
      message: "spawned child is missing piped stdio; the spawn options must request pipes",
    });
  }
}

export interface ManagedProcessHandle extends ProcessHandle {
  readonly label: string;
  /** True when the child exited without an intentional shutdown. */
  readonly crashed: boolean;
  readonly exitInfo: ExitInfo | null;
  readonly lastError: Error | null;
  /** Captured stderr tail, byte-capped, newest text last. */
  stderrText(maxBytes?: number): string;
  /** Resolves on the first stdout byte; rejects on early exit or timeout. */
  waitForStartup(): Promise<void>;
  /** Resolves once the OS reports the child spawned; rejects on spawn error. */
  waitForSpawn(): Promise<void>;
  /** Idempotent graceful shutdown; the reason only appears in logs/errors. */
  shutdown(reason: string, options?: ShutdownOptions): Promise<ShutdownReport>;
}

export interface ManagedProcessInit {
  readonly child: PipedChildProcess;
  readonly label: string;
  readonly platform: Platform;
  /** Spawn-to-first-stdout-byte budget. */
  readonly startupTimeoutMs: number;
  readonly logger?: Logger | undefined;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    resolve: (value: T) => {
      resolveFn(value);
    },
    reject: (reason: unknown) => {
      rejectFn(reason);
    },
  };
}

export class ManagedProcess implements ManagedProcessHandle {
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly label: string;

  private readonly child: PipedChildProcess;
  private readonly platform: Platform;
  private readonly logger: Logger | undefined;
  private readonly capture = new StderrCapture();

  private readonly spawnDeferred = createDeferred<void>();
  private readonly startupDeferred = createDeferred<void>();
  private readonly exitDeferred = createDeferred<ExitInfo>();
  private readonly exitListeners = new Set<(info: ExitInfo) => void>();
  private readonly stderrListeners = new Set<(line: string) => void>();

  private spawnSettled = false;
  private startupSettled = false;
  private exitSettled = false;
  private closeSettled = false;
  private startupTimer: NodeJS.Timeout | null = null;
  private startupTimeoutFlag = false;
  private intentionalShutdown = false;
  private crashedFlag = false;
  private runningFlag = true;
  private exit: ExitInfo | null = null;
  private error: Error | null = null;
  private shutdownPromise: Promise<ShutdownReport> | null = null;

  constructor(init: ManagedProcessInit) {
    this.child = init.child;
    this.pid = init.child.pid ?? -1;
    this.label = init.label;
    this.platform = init.platform;
    this.logger = init.logger;
    this.stdin = init.child.stdin;
    this.stdout = init.child.stdout;
    this.stderr = init.child.stderr;

    // Nobody may await these (for example a crash before startup); keep a
    // rejection from surfacing as an unhandled rejection.
    this.spawnDeferred.promise.catch(() => undefined);
    this.startupDeferred.promise.catch(() => undefined);

    this.child.once("spawn", () => {
      this.spawnSettled = true;
      this.spawnDeferred.resolve();
    });
    this.child.once("error", this.handleError);
    this.child.once("exit", this.handleExit);
    this.child.once("close", () => {
      this.closeSettled = true;
    });
    // A write to a dead child surfaces here; it must never crash the client.
    this.stdin.on("error", () => undefined);
    this.stderr.on("data", (chunk: Buffer | string) => {
      this.ingestStderr(chunk);
    });
    this.stderr.once("end", () => {
      for (const line of this.capture.flush()) this.emitStderrLine(line);
    });
    // `readable` fires without consuming: the ACP layer still gets every byte.
    this.child.stdout.once("readable", this.handleFirstOutput);
    this.child.stdout.once("end", this.handleStdoutEnd);

    this.startupTimer = setTimeout(() => {
      const detail = this.capture.text();
      this.failStartup(
        new StartupTimeoutError(
          `process ${this.pid} (${this.label}) wrote no output within ${init.startupTimeoutMs}ms`,
          detail.length > 0 ? { detail } : {},
        ),
        true,
      );
    }, Math.max(1, init.startupTimeoutMs));
    this.startupTimer.unref();
  }

  get exited(): Promise<ExitInfo> {
    return this.exitDeferred.promise;
  }

  get exitInfo(): ExitInfo | null {
    return this.exit;
  }

  get startupTimedOut(): boolean {
    return this.startupTimeoutFlag;
  }

  get running(): boolean {
    return this.runningFlag;
  }

  get crashed(): boolean {
    return this.crashedFlag;
  }

  get lastError(): Error | null {
    return this.error;
  }

  onExit(listener: (info: ExitInfo) => void): Unsubscribe {
    if (this.exitSettled && this.exit !== null) {
      listener(this.exit);
      return () => undefined;
    }
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  onStderrLine(listener: (line: string) => void): Unsubscribe {
    this.stderrListeners.add(listener);
    return () => {
      this.stderrListeners.delete(listener);
    };
  }

  stderrTail(maxLines = 50): readonly string[] {
    return this.capture.tail(maxLines);
  }

  stderrText(maxBytes?: number): string {
    return this.capture.text(maxBytes);
  }

  waitForSpawn(): Promise<void> {
    return this.spawnDeferred.promise;
  }

  waitForStartup(): Promise<void> {
    return this.startupDeferred.promise;
  }

  /**
   * Awaits exit. Without a timeout it waits indefinitely; with one, expiry
   * rejects with StartupTimeoutError (the contract in src/core/process.ts).
   */
  waitForExit(timeoutMs?: number): Promise<ExitInfo> {
    if (this.exitSettled && this.exit !== null) return Promise.resolve(this.exit);
    if (timeoutMs === undefined || timeoutMs <= 0) return this.exitDeferred.promise;
    return new Promise<ExitInfo>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        action();
      };
      timer = setTimeout(() => {
        finish(() => {
          const detail = this.capture.text();
          reject(
            new StartupTimeoutError(
              `process ${this.pid} (${this.label}) did not exit within ${timeoutMs}ms`,
              detail.length > 0 ? { detail } : {},
            ),
          );
        });
      }, timeoutMs);
      timer.unref();
      void this.exitDeferred.promise.then((info) => {
        finish(() => {
          resolve(info);
        });
      });
    });
  }

  /** Sends a signal to the whole tree; does not mark the exit intentional. */
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exitSettled) return false;
    void killProcessTree(this.pid, this.platform, signal);
    return true;
  }

  shutdown(reason: string, options: ShutdownOptions = {}): Promise<ShutdownReport> {
    this.shutdownPromise ??= this.runShutdown(reason, options);
    return this.shutdownPromise;
  }

  private async runShutdown(reason: string, options: ShutdownOptions): Promise<ShutdownReport> {
    const started = Date.now();
    this.intentionalShutdown = true;
    this.logger?.debug("shutting down agent process", { pid: this.pid, label: this.label, reason });
    if (!this.startupSettled) {
      this.failStartup(
        new ConnectionClosedError(`process ${this.pid} (${this.label}) shut down before startup completed (${reason})`),
      );
    }

    const stdinEndWaitMs = options.stdinEndWaitMs ?? 1_000;
    const termWaitMs = options.termWaitMs ?? 1_000;
    const killWaitMs = options.killWaitMs ?? 500;
    const postExitDrainMs = options.postExitDrainMs ?? 250;

    let escalated: ShutdownReport["escalated"];
    if (this.exitSettled) {
      escalated = "already-exited";
    } else {
      this.endStdin();
      if (await this.waitForExitWithin(stdinEndWaitMs)) {
        escalated = "stdin-end";
      } else {
        await killProcessTree(this.pid, this.platform, "SIGTERM");
        escalated = "sigterm";
        if (!(await this.waitForExitWithin(termWaitMs))) {
          await killProcessTree(this.pid, this.platform, "SIGKILL");
          escalated = "sigkill";
          await this.waitForExitWithin(killWaitMs);
        }
      }
    }

    // Final orphan sweep: the direct child or any group member still alive
    // after the ladder means escalation did not reach the whole tree.
    let orphansKilled = 0;
    if (this.isTreeAlive()) {
      orphansKilled += 1;
      await killProcessTree(this.pid, this.platform, "SIGKILL");
      await this.waitForExitWithin(200);
      this.logger?.warn("agent process tree survived shutdown; forced kill", {
        pid: this.pid,
        label: this.label,
      });
    }

    const pipeDrainTimedOut = await this.drainPipes(postExitDrainMs);
    const report: ShutdownReport = {
      escalated,
      exit: this.exit ?? { code: null, signal: null, at: Date.now() },
      orphansKilled,
      durationMs: Date.now() - started,
      pipeDrainTimedOut,
    };
    this.logger?.debug("agent process shut down", {
      pid: this.pid,
      label: this.label,
      escalated,
      orphansKilled,
      pipeDrainTimedOut,
    });
    return report;
  }

  private endStdin(): void {
    const stdin = this.stdin;
    if (stdin.destroyed || stdin.writableEnded) return;
    try {
      stdin.end();
    } catch {
      // The child may already be gone; EOF is best effort.
    }
  }

  private waitForExitWithin(timeoutMs: number): Promise<boolean> {
    if (this.exitSettled) return Promise.resolve(true);
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (exited: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(exited);
      };
      timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);
      timer.unref();
      void this.exitDeferred.promise.then(() => {
        finish(true);
      });
    });
  }

  private isTreeAlive(): boolean {
    if (isProcessAlive(this.pid)) return true;
    return isProcessGroupAlive(this.pid, this.platform);
  }

  /** Bounded drain after exit; descendants may hold the pipes open forever. */
  private drainPipes(timeoutMs: number): Promise<boolean> {
    if (this.closeSettled) {
      this.destroyPipes();
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (timedOut: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        this.child.off("close", onClose);
        resolve(timedOut);
      };
      const onClose = (): void => {
        finish(false);
      };
      timer = setTimeout(() => {
        finish(true);
      }, Math.max(0, timeoutMs));
      timer.unref();
      this.child.once("close", onClose);
    }).then((timedOut) => {
      this.destroyPipes();
      return timedOut;
    });
  }

  private destroyPipes(): void {
    for (const line of this.capture.flush()) this.emitStderrLine(line);
    try {
      this.stdout.destroy();
    } catch {
      // Already destroyed.
    }
    try {
      this.stderr.destroy();
    } catch {
      // Already destroyed.
    }
  }

  private readonly handleFirstOutput = (): void => {
    // 'readable' also fires at EOF with nothing to read; only real bytes mean
    // the agent has started speaking.
    if (this.child.stdout.readableLength === 0) return;
    this.child.stdout.off("readable", this.handleFirstOutput);
    this.child.stdout.off("end", this.handleStdoutEnd);
    this.settleStartup();
  };

  private readonly handleStdoutEnd = (): void => {
    this.child.stdout.off("readable", this.handleFirstOutput);
    if (this.startupSettled) return;
    const detail = this.capture.text();
    this.failStartup(
      new StartupTimeoutError(
        `process ${this.pid} (${this.label}) closed stdout before writing any output`,
        detail.length > 0 ? { detail } : {},
      ),
    );
  };

  private readonly handleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.finalizeExit({ code, signal, at: Date.now() });
  };

  private readonly handleError = (error: Error): void => {
    this.error = error;
    if (!this.spawnSettled) {
      const failure = new AppError({
        code: "internal",
        message: `failed to spawn ${this.label}: ${error.message}`,
        cause: error,
      });
      this.spawnSettled = true;
      this.spawnDeferred.reject(failure);
      this.failStartup(failure);
    }
    this.finalizeExit({ code: null, signal: null, at: Date.now() });
  };

  private finalizeExit(info: ExitInfo): void {
    if (this.exitSettled) return;
    this.exitSettled = true;
    this.exit = info;
    this.runningFlag = false;
    this.crashedFlag = !this.intentionalShutdown;
    this.clearStartupTimer();
    if (!this.startupSettled) this.failStartupAfterExit(info);
    const listeners = [...this.exitListeners];
    this.exitListeners.clear();
    for (const listener of listeners) {
      try {
        listener(info);
      } catch {
        // A listener must never break exit bookkeeping.
      }
    }
    this.exitDeferred.resolve(info);
  }

  /**
   * Startup rejection waits for pipe close (bounded) so the stderr tail in the
   * error is the tail the agent actually wrote, not a half-drained prefix.
   */
  private failStartupAfterExit(info: ExitInfo): void {
    if (this.startupSettled) return;
    const reject = (): void => {
      const detail = this.capture.text();
      this.failStartup(
        new StartupTimeoutError(
          `process ${this.pid} (${this.label}) exited before writing any output ` +
            `(code ${String(info.code)}, signal ${String(info.signal)})`,
          detail.length > 0 ? { detail } : {},
        ),
      );
    };
    if (this.closeSettled) {
      reject();
      return;
    }
    const timer = setTimeout(reject, 250);
    timer.unref();
    this.child.once("close", () => {
      clearTimeout(timer);
      reject();
    });
  }

  private settleStartup(): void {
    if (this.startupSettled) return;
    this.startupSettled = true;
    this.clearStartupTimer();
    this.startupDeferred.resolve();
  }

  private failStartup(error: Error, timedOut = false): void {
    if (this.startupSettled) return;
    this.startupSettled = true;
    this.startupTimeoutFlag = timedOut;
    this.clearStartupTimer();
    this.startupDeferred.reject(error);
  }

  private clearStartupTimer(): void {
    if (this.startupTimer === null) return;
    clearTimeout(this.startupTimer);
    this.startupTimer = null;
  }

  private ingestStderr(chunk: Buffer | string): void {
    for (const line of this.capture.push(chunk)) this.emitStderrLine(line);
  }

  private emitStderrLine(line: string): void {
    for (const listener of this.stderrListeners) {
      try {
        listener(line);
      } catch {
        // Diagnostics listeners must not break stderr capture.
      }
    }
    this.logger?.warn(line, { label: this.label, stream: "stderr" });
  }
}
