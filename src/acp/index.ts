/**
 * Public surface of src/acp (components 3, 5, 6).
 *
 * Later tasks (session, permissions, cli) import from here; nothing in this
 * directory imports src/tui.
 */

export * from "./client.js";
export * from "./fs.js";
export * from "./path-guard.js";
export * from "./registry.js";
export * from "./terminal.js";
