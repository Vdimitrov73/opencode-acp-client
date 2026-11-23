/**
 * Public surface of src/session (component 4).
 *
 * The CLI and TUI import the manager from here; nothing in this directory
 * imports src/tui.
 */

export {
  AUTH_SETUP_HINT,
  DEFAULT_CANCEL_TIMEOUT_MS,
  SessionManager,
  type CancelHook,
  type PromptOptions,
  type SessionManagerOptions,
} from "./manager.js";
export {
  AuthError,
  PromptInFlightError,
  SessionError,
  type PromptResult,
  type SessionHandle,
  type SessionListOptions,
  type SessionListPage,
} from "./types.js";
