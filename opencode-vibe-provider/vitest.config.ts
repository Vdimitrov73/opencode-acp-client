import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Mirror of opencode-plugin/vitest.config.ts: tests must exercise the facade
// built from the same checkout, so the specifier aliases to the live sources.
const rootFacade = fileURLToPath(
  new URL("../src/vibe/index.ts", import.meta.url),
);

export default defineConfig({
  resolve: {
    alias: [{ find: "opencode-acp-client/vibe", replacement: rootFacade }],
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    passWithNoTests: true,
    // Files spawn subprocesses (fake agent / opencode serve); keep them serial.
    fileParallelism: false,
  },
});
