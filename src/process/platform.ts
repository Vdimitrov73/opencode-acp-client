/**
 * Platform normalization for the process layer (docs/architecture.md 7.1).
 *
 * `process.platform` is a Node-owned string; the rest of the codebase compares
 * against the closed `Platform` union, so the mapping lives in one place and
 * never assumes Linux.
 */

import type { Platform } from "../core/process.js";

/** Maps `process.platform` onto the closed union used by the process layer. */
export function currentPlatform(): Platform {
  switch (process.platform) {
    case "win32":
      return "win32";
    case "darwin":
      return "darwin";
    default:
      return "linux";
  }
}
