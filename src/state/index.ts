/**
 * Public surface of the state module (component 8).
 *
 * Pure: no I/O imports, no imports from src/cli (docs/architecture.md 6.1).
 */

export {
  createStateStore,
  type CreateStateStoreOptions,
  type StateStore,
} from "./store.js";
export {
  DEFAULT_MAX_FINALIZED_MESSAGES,
  cancelTurnState,
  finishTurnState,
  initialViewState,
  recordError,
  recordUnknown,
  reduceSessionUpdate,
  setConnectionState,
  setSessionInfoState,
  type ReduceOptions,
} from "./reducer.js";
export {
  MAX_OUTPUT_CHARS,
  MAX_TEXT_CHARS,
  appendReasoningSegment,
  appendTextSegment,
  capExcerpt,
  capText,
  countChangedLines,
  removeSegments,
  upsertSegment,
} from "./segments.js";
export {
  MAX_STATE_ERRORS,
  MAX_UNKNOWN_UPDATES,
  addErrorSegment,
  addUnknownRecord,
} from "./unknown.js";
