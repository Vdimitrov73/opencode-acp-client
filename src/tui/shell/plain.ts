/**
 * Non-TTY degradation (docs/research/tui-stack.md 9.1/9.11).
 *
 * When stdout is not a terminal (pipes, CI, mintty without winpty) ink's raw
 * mode cannot run. The composition root checks `isTTY()` and uses these line
 * helpers instead of rendering; the ACP layer is unaffected.
 */

import type { ViewState } from "../../core/state.js";
import { APP_NAME, describeConnection, sessionLabel } from "../types.js";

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
