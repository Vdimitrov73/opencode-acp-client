// Registers the repository's TypeScript ESM loader before any src/ module is
// imported. tests/integration/helpers/ts-loader.mjs maps "./x.js" onto "./x.ts"
// and transpiles it, which is the same trick helpers/client-runner.mjs uses.
//
// This module deliberately imports nothing from src: it must run before the
// loader exists.

import { register } from "node:module";

let registered = false;

export function registerTsLoader() {
  if (registered) return;
  registered = true;
  // Absolute file URL, so the parent URL does not matter.
  register(new URL("../../integration/helpers/ts-loader.mjs", import.meta.url).href);
}
