#!/usr/bin/env node
/**
 * CLI entry point (package.json bin -> dist/cli/main.js).
 *
 * Mode dispatch only: `--help`/`--version` short-circuit, `--check` runs the
 * handshake-only diagnostic, and anything else is a usage error - the
 * interactive terminal UI was removed; interactive sessions belong to the
 * opencode-vibe-provider plugin. Exit codes follow docs/architecture.md
 * 7.11: 0 ok, 1 runtime or diagnostic failure, 2 usage error.
 */

import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConfigManager,
  type ClientConfig,
  type ConfigManager,
} from "../config/index.js";
import { AppError, isAppError, UsageError } from "../core/index.js";
import type { Logger } from "../core/logging.js";
import { NULL_LOGGER, createLogger } from "../logging/index.js";
import { TOOL_NAME, parseArgs, usageText, type CliOptions } from "./args.js";
import { runCheck } from "./check.js";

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

  if (options.mode !== "check") {
    return reportUsage(
      new UsageError(
        "the interactive terminal UI was removed in this build; use --check for the diagnostic, or the opencode-vibe-provider OpenCode plugin for interactive sessions",
      ),
      version,
    );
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
