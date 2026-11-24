/**
 * Status bar: activity, connection, cwd, session and the shortcut hints
 * (docs/architecture.md 7.10). Derived from `ViewState`; no I/O.
 */

import { Box, Text } from "ink";
import type { ReactElement } from "react";
import {
  describeConnection,
  sessionLabel,
  supportsKittyKeys,
  truncateMiddle,
  type StatusBarProps,
  type TerminalEnv,
} from "../types.js";

const DEFAULT_WIDTH = 80;

const BASE_HINTS = "Esc cancel | Ctrl+C clear | Ctrl+Q quit";

export const SHORTCUT_HINTS = `Ctrl+Enter send | Ctrl+S send | ${BASE_HINTS}`;

/** win32 legacy console: Ctrl+Enter is indistinguishable from Enter. */
export const WIN32_SHORTCUT_HINTS = `Ctrl+S send | ${BASE_HINTS}`;

/** Shortcut hint matching the send key this terminal can actually report. */
export function shortcutHints(signals: TerminalEnv = {}): string {
  const platform = signals.platform ?? process.platform;
  if (platform === "win32" && !supportsKittyKeys(signals)) return WIN32_SHORTCUT_HINTS;
  return SHORTCUT_HINTS;
}

const ACTIVITY_COLORS = {
  idle: "green",
  prompting: "yellow",
  "waiting-permission": "magenta",
  connecting: "cyan",
} as const;

function activityLabel(props: StatusBarProps): string {
  return props.activity === "waiting-permission" ? "waiting for permission" : props.activity;
}

export function StatusBar(props: StatusBarProps): ReactElement {
  const width = props.width ?? DEFAULT_WIDTH;
  const connection = describeConnection(
    props.view.connection.status,
    props.view.connection.detail,
  );
  const session = sessionLabel(props.view, props.activity === "prompting");
  const fixed =
    `activity: ${activityLabel(props)} | ${connection.label} | cwd: cwd | session: ${session}`
      .length;
  const cwd = truncateMiddle(props.view.projectDir, Math.max(8, width - fixed));

  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text color={ACTIVITY_COLORS[props.activity]}>
          {`activity: ${activityLabel(props)}`}
        </Text>
        {` | ${connection.label} | cwd: ${cwd} | session: ${session}`}
      </Text>
      <Text dimColor wrap="truncate">
        {shortcutHints(props.terminal)}
      </Text>
    </Box>
  );
}
