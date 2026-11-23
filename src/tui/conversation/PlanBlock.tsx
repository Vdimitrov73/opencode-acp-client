/**
 * Plan list: entry status markers plus ASCII-only content.
 * Entries come straight from the reducer and are untrusted agent text.
 */

import { Box, Text } from "ink";
import React from "react";

import type { PlanEntry } from "../../core/index.js";
import { sanitizeText } from "./sanitize.js";

const STATUS_MARKERS: Readonly<Record<string, string>> = {
  completed: "[x]",
  in_progress: "[>]",
  pending: "[ ]",
};

export interface PlanBlockProps {
  readonly entries: readonly PlanEntry[];
}

function markerFor(status: unknown): string {
  return typeof status === "string" ? (STATUS_MARKERS[status] ?? "[?]") : "[?]";
}

export function PlanBlock({ entries }: PlanBlockProps): React.ReactElement {
  const safeEntries = Array.isArray(entries) ? entries : [];
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text dimColor>{"plan"}</Text>
      {safeEntries.map((entry, index) => {
        const content =
          typeof entry?.content === "string" ? sanitizeText(entry.content) : "";
        const status = entry?.status;
        return (
          <Text key={`${index}:${content}`} dimColor={status === "completed"}>
            {`${markerFor(status)} ${content}`}
          </Text>
        );
      })}
    </Box>
  );
}
