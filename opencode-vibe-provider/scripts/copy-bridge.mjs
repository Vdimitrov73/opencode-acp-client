// Copies the stdio MCP bridge script into dist/ beside the compiled output.
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
copyFileSync(join(root, "src", "bridge.mjs"), join(root, "dist", "bridge.mjs"));
