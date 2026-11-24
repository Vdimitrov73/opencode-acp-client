/**
 * Non-TTY and non-VT degradation (docs/research/tui-stack.md 9.1/9.11).
 *
 * When stdout is not a terminal (pipes, CI, mintty without winpty) ink's raw
 * mode cannot run. The same line helpers cover a terminal that cannot process
 * ANSI/VT escape sequences (a legacy win32 conhost without virtual terminal
 * processing): ink's redraw would then append every frame instead of erasing
 * it (docs/debug/20261124-windows-tui.md B1). The composition root checks
 * `isTTY()`/`detectAnsiSupport()` and uses these helpers instead of rendering;
 * the ACP layer is unaffected.
 */

import type { ViewState } from "../../core/state.js";
import {
  APP_NAME,
  describeConnection,
  sessionLabel,
  type TerminalEnv,
} from "../types.js";

export interface PlainStateOptions {
  readonly appName?: string;
  readonly version?: string;
  readonly prompting?: boolean;
}

export type PlainLineWriter = (line: string) => void;

/** True only for a real terminal stream; `isTTY` is absent when piped. */
export function isTTY(stream: { readonly isTTY?: boolean } | undefined = process.stdout): boolean {
  return stream?.isTTY === true;
}

export interface AnsiSupportSignals extends TerminalEnv {
  /** Whether stdout is a terminal; a pipe never interprets escape codes. */
  readonly isTTY: boolean;
}

/**
 * True when the console honours ANSI/VT escape sequences.
 *
 * Fail-closed. Off win32 a terminal is assumed ANSI-capable (terms, WSL,
 * mintty). A win32 console counts only with a positive marker - Windows
 * Terminal (`WT_SESSION`), ANSICON, ConEmu with ANSI enabled, or a real
 * non-`dumb` TERM - because a legacy conhost silently ignores the erase
 * sequences ink redraws with.
 */
export function detectAnsiSupport(signals: AnsiSupportSignals): boolean {
  if (!signals.isTTY) return false;
  const platform = signals.platform ?? process.platform;
  if (platform !== "win32") return true;
  const env = signals.env ?? process.env;
  if ((env.WT_SESSION ?? "").length > 0) return true;
  if (env.ANSICON !== undefined) return true;
  if (env.ConEmuANSI === "ON") return true;
  const term = (env.TERM ?? "").trim().toLowerCase();
  return term.length > 0 && term !== "dumb";
}

/** Deterministic one-line status projection shared with the header. */
export function plainStatusLines(view: ViewState, options: PlainStateOptions = {}): string[] {
  const appName = options.appName ?? APP_NAME;
  const version = options.version ?? "";
  const connection = describeConnection(view.connection.status, view.connection.detail);
  const identity = version.length > 0 ? `${appName} ${version}` : appName;
  const agent =
    view.agent === null ? "vibe-acp" : `Vibe ${view.agent.name} ${view.agent.version}`.trim();
  return [
    `${identity} | ${agent} | ${connection.label} | ${view.projectDir} | session: ${sessionLabel(
      view,
      options.prompting ?? false,
    )}`,
  ];
}

export function writePlainState(
  view: ViewState,
  write: PlainLineWriter = (line) => {
    process.stdout.write(`${line}\n`);
  },
  options: PlainStateOptions = {},
): void {
  for (const line of plainStatusLines(view, options)) write(line);
}
