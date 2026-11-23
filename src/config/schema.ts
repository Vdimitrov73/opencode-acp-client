/**
 * Client config file schema (task T17, docs/architecture.md 7.8).
 *
 * The canonical schema lives in src/core/config.ts (exePath, extraArgs, theme,
 * permissionPolicy, logLevel, timeouts); this module only adds the one field
 * that is a per-user preference rather than a runtime option: an optional
 * default project directory. Everything else is inherited verbatim, including
 * strict mode, so unknown keys stay a hard validation error.
 */

import { z } from "zod";
import { appConfigSchema, type AppConfig } from "../core/config.js";
import { ConfigError } from "../core/errors.js";

export const clientConfigSchema = appConfigSchema
  .extend({
    /** Default directory to run in when the CLI is invoked without one. */
    projectDir: z.string().trim().min(1).optional(),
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
] as const satisfies readonly (keyof ClientConfig)[];

export type ClientConfigKey = (typeof CLIENT_CONFIG_KEYS)[number];

export type ConfigOrigin = "default" | "file" | "cli";

/** Fresh defaults per call; projectDir stays absent unless configured. */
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

/** Narrows a validated client config to the runtime-facing core config. */
export function toAppConfig(config: ClientConfig): AppConfig {
  const runtime: Record<string, unknown> = { ...config };
  delete runtime.projectDir;
  return appConfigSchema.parse(runtime);
}
