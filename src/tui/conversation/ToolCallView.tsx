/**
 * One tool call row. Collapsed by default: status marker, kind and title plus
 * the first location. Failed calls always show the error excerpt. Expansion is
 * driven by the owning shell through `expandedToolCalls` (keyed by toolCallId),
 * so the conversation view stays stateless and testable.
 */

import { Box, Text } from "ink";
import React from "react";

import type { ToolCallLocation, ToolCallSegment } from "../../core/index.js";
import { formatValue } from "./render.js";
import { sanitizeText, truncateText } from "./sanitize.js";

const STATUS_MARKERS: Readonly<Record<string, string>> = {
  pending: "[..]",
  in_progress: "[>>]",
  completed: "[ok]",
  failed: "[!!]",
  cancelled: "[--]",
};

type StatusColor = "red" | "green" | "yellow" | "gray";

const STATUS_COLORS: Readonly<Record<string, StatusColor>> = {
  pending: "gray",
  in_progress: "yellow",
  completed: "green",
  failed: "red",
  cancelled: "gray",
};

export const MAX_COLLAPSED_EXCERPT_CHARS = 1_000;
export const MAX_EXPANDED_EXCERPT_CHARS = 4_000;

export interface ToolCallViewProps {
  readonly segment: ToolCallSegment;
  readonly expanded: boolean;
}

function readStatus(segment: ToolCallSegment): string {
  const status: unknown = segment.status;
  return typeof status === "string" && STATUS_MARKERS[status] !== undefined
    ? status
    : "pending";
}

function readLocations(segment: ToolCallSegment): readonly ToolCallLocation[] {
  const locations: unknown = segment.locations;
  return Array.isArray(locations) ? (locations as readonly ToolCallLocation[]) : [];
}

function formatLocation(location: ToolCallLocation): string {
  const path = typeof location?.path === "string" ? sanitizeText(location.path) : "";
  const line = typeof location?.line === "number" ? `:${location.line}` : "";
  return `${path}${line}`;
}

export function ToolCallView({ segment, expanded }: ToolCallViewProps): React.ReactElement {
  const status = readStatus(segment);
  const marker = STATUS_MARKERS[status] ?? "[??]";
  const color = STATUS_COLORS[status];
  const kind =
    typeof segment.toolKind === "string" && segment.toolKind.length > 0
      ? segment.toolKind
      : "other";
  const title =
    typeof segment.title === "string" && segment.title.length > 0
      ? sanitizeText(segment.title)
      : "(untitled tool call)";
  const locations = readLocations(segment);
  const firstLocation = locations[0];
  const excerpt =
    typeof segment.outputExcerpt === "string" ? sanitizeText(segment.outputExcerpt) : "";
  const terminalId =
    typeof segment.terminalId === "string" && segment.terminalId.length > 0
      ? segment.terminalId
      : null;

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text color={color}>{`${marker} ${kind} ${title}`}</Text>
      {firstLocation !== undefined ? (
        <Text dimColor>{`  ${formatLocation(firstLocation)}`}</Text>
      ) : null}
      {status === "failed" && excerpt.length > 0 ? (
        <Text color="red">
          {truncateText(excerpt, MAX_COLLAPSED_EXCERPT_CHARS)}
        </Text>
      ) : null}
      {expanded ? (
        <Box flexDirection="column" marginLeft={2}>
          <Text dimColor>{"args:"}</Text>
          <Text>{formatValue(segment.rawInput)}</Text>
          {excerpt.length > 0 ? (
            <>
              <Text dimColor>{"output:"}</Text>
              <Text>{truncateText(excerpt, MAX_EXPANDED_EXCERPT_CHARS)}</Text>
            </>
          ) : null}
          {terminalId !== null ? <Text dimColor>{`terminal: ${terminalId}`}</Text> : null}
          {locations.map((location, index) => (
            <Text key={`${index}:${formatLocation(location)}`} dimColor>
              {`  ${formatLocation(location)}`}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}
