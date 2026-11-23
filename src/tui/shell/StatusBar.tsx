/**
 * Status bar: activity, connection, cwd, session and the shortcut hints
 * (docs/architecture.md 7.10). Derived from `ViewState`; no I/O.
 */

import { Box, Text } from "ink";
import type { ReactElement } from "react";
import {
  describeConnection,
  sessionLabel,
  truncateMiddle,
  type StatusBarProps,
} from "../types.js";

const DEFAULT_WIDTH = 80;

export const SHORTCUT_HINTS =
  "Ctrl+Enter send | Ctrl+S send | Esc cancel | Ctrl+C clear | Ctrl+Q quit";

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
        {SHORTCUT_HINTS}
      </Text>
    </Box>
  );
}
