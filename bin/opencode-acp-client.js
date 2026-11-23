#!/usr/bin/env node
/**
 * Thin launcher for the built CLI (dist/cli/main.js).
 *
 * Task T07 ships the launcher and the package.json bin entry; task T16 fills in
 * src/cli/main.ts. Until the build exists we fail with a clear message and a
 * dedicated exit code instead of an unhandled ERR_MODULE_NOT_FOUND.
 */
import("../dist/cli/main.js").catch((error) => {
  const code =
    error && typeof error === "object" && "code" in error ? String(error.code) : "unknown";
  const missing = code === "ERR_MODULE_NOT_FOUND";
  const message = missing
    ? "opencode-acp-client: build output not found. Run `npm run build` first.\n"
    : `opencode-acp-client: failed to start (${code}): ${
        error instanceof Error ? error.message : String(error)
      }\n`;
  process.stderr.write(message);
  process.exitCode = missing ? 3 : 1;
});
