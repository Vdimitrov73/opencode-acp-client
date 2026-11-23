/**
 * Public surface of src/process (component 2).
 *
 * Later modules (cli, acp) import from here; nothing in this directory imports
 * src/tui, src/session or src/state.
 */

export * from "./discovery.js";
export * from "./env.js";
export * from "./handle.js";
export * from "./kill.js";
export * from "./manager.js";
export * from "./platform.js";
export * from "./stderr.js";
