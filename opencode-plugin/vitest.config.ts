import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The plugin package ships with an installed snapshot of `opencode-acp-client`
// in node_modules; tests must exercise the facade built from the same checkout,
// so the specifier is aliased to the root package's live sources.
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
    // The loading suite boots a real OpenCode server; that file raises its own
    // bounded per-test timeout. Everything else stays at 30 s.
    passWithNoTests: true,
    // One subprocess per test owns a slot at concurrency 1; parallel files would
    // only add port and temp-dir contention against the same fake agent.
    fileParallelism: false,
  },
});
