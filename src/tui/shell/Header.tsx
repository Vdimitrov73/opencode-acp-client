/**
 * One-line header: app identity, agent indicator, connection state, project
 * directory and session status (docs/architecture.md 7.10, 8).
 *
 * Pure render: everything is derived from `ViewState` and the `prompting`
 * flag; no ACP access happens here.
 */

import { Box, Text } from "ink";
import type { ReactElement } from "react";
import {
  describeConnection,
  sessionLabel,
  truncateMiddle,
  type HeaderProps,
} from "../types.js";

const DEFAULT_WIDTH = 80;

function agentLabel(props: HeaderProps): string {
  if (props.view.agent === null) return "vibe-acp";
  const { name, version } = props.view.agent;
  return version.length > 0 ? `Vibe ${name} ${version}` : `Vibe ${name}`;
}

const CONNECTION_COLORS = {
  connected: "green",
  connecting: "yellow",
  disconnected: "gray",
  error: "red",
} as const;

export function Header(props: HeaderProps): ReactElement {
  const width = props.width ?? DEFAULT_WIDTH;
  const identity =
    props.version.length > 0 ? `${props.appName} ${props.version}` : props.appName;
  const connection = describeConnection(
    props.view.connection.status,
    props.view.connection.detail,
  );
  const tail = ` | session: ${sessionLabel(props.view, props.prompting)}`;
  const left = `${identity} | ${agentLabel(props)} | ${connection.label}`;
  const fixed = left.length + tail.length;
  const dirWidth = Math.max(8, width - fixed);
  const projectDir = truncateMiddle(props.view.projectDir, dirWidth);

  return (
    <Box>
      <Text wrap="truncate">
        <Text bold>{identity}</Text>
        {` | ${agentLabel(props)} | `}
        <Text color={CONNECTION_COLORS[connection.label]}>{connection.label}</Text>
        {` | ${projectDir}${tail}`}
      </Text>
    </Box>
  );
}
