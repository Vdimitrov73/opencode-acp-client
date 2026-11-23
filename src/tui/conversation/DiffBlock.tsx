/**
 * Diff preview for a `ToolCallContent {type:"diff"}` segment.
 * The +/- lines are colored by render.ts; this component adds the header.
 */

import { Box, Text } from "ink";
import React from "react";

import type { DiffSegment } from "../../core/index.js";
import { renderDiff } from "./render.js";
import { sanitizeText } from "./sanitize.js";

export interface DiffBlockProps {
  readonly segment: DiffSegment;
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function DiffBlock({ segment }: DiffBlockProps): React.ReactElement {
  const path =
    typeof segment.path === "string" && segment.path.length > 0
      ? sanitizeText(segment.path)
      : "(unknown path)";
  const added = countOf(segment.added);
  const removed = countOf(segment.removed);
  const body = renderDiff(segment.oldText ?? null, segment.newText);
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text dimColor>{`diff ${path} (+${added} -${removed})`}</Text>
      <Text>{body}</Text>
    </Box>
  );
}
