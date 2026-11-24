/**
 * Public surface of the TUI shell (component 9, shell half).
 *
 * The composition root (T16) renders `ShellApp` with ink, passing the
 * conversation node from `../conversation`, the permission manager, and the
 * intent callbacks. Non-TTY entry points use `isTTY`/`writePlainState`.
 */

export { ShellApp } from "./App.js";
export { Header } from "./Header.js";
export { InputBox } from "./InputBox.js";
export { PermissionPrompt } from "./PermissionPrompt.js";
export {
  SHORTCUT_HINTS,
  StatusBar,
  WIN32_SHORTCUT_HINTS,
  shortcutHints,
} from "./StatusBar.js";
export {
  detectAnsiSupport,
  isTTY,
  plainStatusLines,
  writePlainState,
  type AnsiSupportSignals,
  type PlainLineWriter,
  type PlainStateOptions,
} from "./plain.js";
