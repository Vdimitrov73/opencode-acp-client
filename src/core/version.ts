/**
 * Package version read from the installed package.json.
 *
 * The CLI, `--check` diagnostic and reusable facade all report the same real
 * package version in ACP `clientInfo.version`. When running from a partial
 * install the version is cosmetic, so failures fall back to "0.0.0".
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function readPackageVersion(): string {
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

/** Version of the running package, resolved once per process. */
export const PACKAGE_VERSION = readPackageVersion();
