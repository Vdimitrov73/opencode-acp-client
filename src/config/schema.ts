/**
 * Client config file schema (task T17, docs/architecture.md 7.8).
 *
 * The canonical schema lives in src/core/config.ts (exePath, extraArgs, theme,
 * permissionPolicy, logLevel, timeouts); this module adds the per-user
 * preferences: an optional default project directory and the TUI renderer
 * mode. Everything else is inherited verbatim, including strict mode, so
 * unknown keys stay a hard validation error.
 */

import { z } from "zod";
import { appConfigSchema, type AppConfig } from "../core/config.js";
import { ConfigError } from "../core/errors.js";

/**
 * Renderer preference: `auto` drops to plain lines when the console cannot
 * process ANSI redraws, `ink` forces the interactive renderer and `plain`
 * forces one status line per state change.
 */
export const TUI_MODES = ["auto", "ink", "plain"] as const;

export type TuiMode = (typeof TUI_MODES)[number];

export const clientConfigSchema = appConfigSchema
  .extend({
    /** Default directory to run in when the CLI is invoked without one. */
    projectDir: z.string().trim().min(1).optional(),
    /** Absent means `auto`; kept optional so default parses stay unchanged. */
    tuiMode: z.enum(TUI_MODES).optional(),
  })
  .strict();

export type ClientConfig = z.infer<typeof clientConfigSchema>;

/** Keys tracked by ConfigManager.origins. */
export const CLIENT_CONFIG_KEYS = [
  "exePath",
  "extraArgs",
  "theme",
  "permissionPolicy",
  "logLevel",
  "startupTimeoutMs",
  "requestTimeoutMs",
  "projectDir",
  "tuiMode",
] as const satisfies readonly (keyof ClientConfig)[];

export type ClientConfigKey = (typeof CLIENT_CONFIG_KEYS)[number];

export type ConfigOrigin = "default" | "file" | "cli";

/** Fresh defaults per call; projectDir/tuiMode stay absent unless configured. */
export function defaultClientConfig(): ClientConfig {
  return clientConfigSchema.parse({});
}

/** Validates untrusted file/override input, throwing ConfigError with field paths. */
export function parseClientConfig(candidate: unknown): ClientConfig {
  const result = clientConfigSchema.safeParse(candidate);
  if (!result.success) {
    const fields = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError("invalid configuration", { detail: fields, cause: result.error });
  }
  return result.data;
}

/** Runtime-facing config: AppConfig plus the renderer preference. */
export type RuntimeConfig = AppConfig & { readonly tuiMode?: TuiMode };

/** Narrows a validated client config to the runtime-facing core config. */
export function toAppConfig(config: ClientConfig): RuntimeConfig {
  const runtime: Record<string, unknown> = { ...config };
  delete runtime.projectDir;
  const tuiMode = config.tuiMode;
  // The core schema is strict and does not know tuiMode; strip it before
  // parsing and re-attach it so the renderer preference survives the CLI path.
  delete runtime.tuiMode;
  const parsed = appConfigSchema.parse(runtime);
  return tuiMode === undefined ? parsed : { ...parsed, tuiMode };
}
