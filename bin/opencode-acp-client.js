#!/usr/bin/env node
/**
 * Thin launcher for the built CLI (dist/cli/main.js).
 *
 * The build output exports `main()`; this shim only turns a missing build into
 * a clear message and a dedicated exit code instead of an unhandled
 * ERR_MODULE_NOT_FOUND. All argument parsing and exit codes live in main().
 */
import("../dist/cli/main.js")
  .then(async (module) => {
    if (typeof module.main !== "function") {
      throw new Error("dist/cli/main.js does not export main()");
    }
    const code = await module.main();
    // Keep an exit code already selected by a signal guard.
    if (process.exitCode === undefined) process.exitCode = code;
  })
  .catch((error) => {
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
