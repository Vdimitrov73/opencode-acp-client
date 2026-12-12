/**
 * Public surface of src/permissions (component 7).
 *
 * UI-agnostic: consumers (the CLI wiring, the facade) import from here; this
 * module never imports src/cli.
 */

export * from "./types.js";
export * from "./policy.js";
export * from "./manager.js";
