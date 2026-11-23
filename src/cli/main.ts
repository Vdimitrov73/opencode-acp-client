#!/usr/bin/env node
/**
 * CLI entry point (package.json bin -> dist/cli/main.js).
 *
 * Mode dispatch only: `--help`/`--version` short-circuit, `--check` runs the
 * handshake-only diagnostic, everything else composes and starts the TUI app
 * (src/app.ts). Exit codes follow docs/architecture.md 7.11: 0 ok, 1 runtime
 * or diagnostic failure, 2 usage error.
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { composeApp, type AppRuntime } from "../app.js";
import { installExitGuards } from "../process/index.js";
import {
  createConfigManager,
  toAppConfig,
  type ClientConfig,
  type ConfigManager,
} from "../config/index.js";
import { AppError, isAppError, NotInstalledError, UsageError } from "../core/index.js";
import type { Logger } from "../core/logging.js";
import { NULL_LOGGER, createLogger } from "../logging/index.js";
import { TOOL_NAME, parseArgs, usageText, type CliOptions } from "./args.js";
import { VIBE_INSTALL_HINT, runCheck } from "./check.js";

interface TuiInput {
  readonly options: CliOptions;
  readonly config: ClientConfig;
  readonly logger: Logger;
  readonly version: string;
  readonly agentArgs: readonly string[];
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const version = readToolVersion();

  let options: CliOptions;
  try {
    options = await parseArgs(argv);
  } catch (error) {
    return reportUsage(error, version);
  }

  if (options.help) {
    process.stdout.write(`${usageText(version)}\n`);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${version}\n`);
    return 0;
  }

  const configManager = createConfigManager();
  let config: ClientConfig;
  try {
    config = await configManager.load(
      options.exePathOverride === undefined ? {} : { exePath: options.exePathOverride },
    );
  } catch (error) {
    process.stderr.write(`${TOOL_NAME}: ${describeError(error)}\n`);
    return isAppError(error) ? error.exitCode : 2;
  }

  const logger = createAppLogger(config, configManager);
  const agentArgs = [...config.extraArgs, ...options.agentArgs];

  if (options.mode === "check") {
    const result = await runCheck({
      projectDir: options.projectDir,
      executablePath: config.exePath,
      args: agentArgs,
      version,
      logger,
    });
    await logger.flush().catch(() => undefined);
    return result.exitCode;
  }

  return runTui({ options, config, logger, version, agentArgs });
}

async function runTui(input: TuiInput): Promise<number> {
  const app = composeApp({
    projectDir: input.options.projectDir,
    config: toAppConfig(input.config),
    executablePath: input.config.exePath,
    args: input.agentArgs,
    version: input.version,
    logger: input.logger,
  });

  let runtime: AppRuntime;
  try {
    runtime = await app.start();
  } catch (error) {
    await app.stop("startup-failed").catch(() => undefined);
    process.stderr.write(`${TOOL_NAME}: ${describeRuntimeError(error)}\n`);
    return isAppError(error) ? error.exitCode : 1;
  }

  const detach = installExitGuards(runtime.processManager, {
    reason: "tui-signal",
    onSignal: () => {
      runtime.quit();
    },
  });

  try {
    await runtime.done;
  } finally {
    detach();
    await app.stop("tui-exit");
  }

  await input.logger.flush().catch(() => undefined);
  return 0;
}

function createAppLogger(config: ClientConfig, manager: ConfigManager): Logger {
  try {
    return createLogger(config, manager.paths());
  } catch (error) {
    process.stderr.write(`${TOOL_NAME}: file logging disabled (${describeError(error)})\n`);
    return NULL_LOGGER;
  }
}

function reportUsage(error: unknown, version: string): number {
  process.stderr.write(`${TOOL_NAME}: ${describeError(error)}\n\n${usageText(version)}`);
  if (error instanceof UsageError) return 2;
  if (error instanceof AppError) return error.exitCode;
  return 2;
}

function describeRuntimeError(error: unknown): string {
  if (error instanceof NotInstalledError) {
    return (
      `${error.message}\n${VIBE_INSTALL_HINT}\n` +
      "Alternatively pass --vibe-acp <path> (or set OPENCODE_ACP_CLIENT_VIBE_ACP)."
    );
  }
  if (isAppError(error)) {
    return error.detail === null ? error.message : `${error.message}\n${error.detail}`;
  }
  return describeError(error);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readToolVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(join(here, "..", "..", "package.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && "version" in parsed) {
      const value = (parsed as { version?: unknown }).version;
      if (typeof value === "string" && value.length > 0) return value;
    }
  } catch {
    // Running from a partial install: the version is cosmetic, not fatal.
  }
  return "0.0.0";
}

/** True only when this module is the process entry (`node dist/cli/main.js`). */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  void main().then(
    (code) => {
      // A signal guard may already have chosen 128+N; never mask it.
      if (process.exitCode === undefined) process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${TOOL_NAME}: ${describeError(error)}\n`);
      process.exitCode = 1;
    },
  );
}
