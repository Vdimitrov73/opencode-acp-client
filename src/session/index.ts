/**
 * Public surface of src/session (component 4).
 *
 * The CLI and facade import the manager from here; nothing in this directory
 * imports src/cli.
 */

export {
  AUTH_SETUP_HINT,
  DEFAULT_CANCEL_TIMEOUT_MS,
  MAX_MODEL_ALIAS_CHARS,
  SessionManager,
  type CancelHook,
  type PromptOptions,
  type SessionManagerOptions,
} from "./manager.js";
export { ConfigOptionRejectedError } from "../core/index.js";
export {
  AuthError,
  PromptInFlightError,
  SessionError,
  type McpServerEntry,
  type PromptBlock,
  type PromptResult,
  type SessionHandle,
  type SessionListOptions,
  type SessionListPage,
  type WorkspaceTrust,
} from "./types.js";
