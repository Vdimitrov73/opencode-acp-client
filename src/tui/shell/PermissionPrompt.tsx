/**
 * Inline permission prompt (docs/architecture.md 4.4, 7.7).
 *
 * Subscribes to the permission manager's event stream, shows one queued
 * request at a time, and resolves it with the agent-owned option id: number
 * keys 1..n select, Esc answers `cancelled` (DENY on the wire). The manager
 * owns the async request promise, so answering never blocks rendering and any
 * number of requests can be queued behind the visible one.
 */

import { Box, Text, useInput } from "ink";
import { useEffect, useState, type ReactElement } from "react";
import type { PermissionAnswer } from "../../core/permissions.js";
import type { PermissionPromptProps } from "../types.js";

export function PermissionPrompt(props: PermissionPromptProps): ReactElement | null {
  const { source } = props;
  const [pending, setPending] = useState(() => source?.list() ?? []);

  useEffect(() => {
    if (source === null) {
      setPending([]);
      return;
    }
    setPending(source.list());
    return source.subscribe(() => {
      setPending(source.list());
    });
  }, [source]);

  const current = pending[0];

  const respond = (answer: PermissionAnswer): void => {
    if (source === null || current === undefined) return;
    try {
      source.answer(current.id, answer);
    } catch {
      // The request may have been resolved or cancelled by another path
      // (timeout, session/cancel); the next event refreshes the queue.
    }
    setPending(source.list());
  };

  useInput(
    (input, key) => {
      if (current === undefined) return;
      if (key.escape) {
        respond("cancelled");
        return;
      }
      if (key.ctrl || key.meta) return;
      const index = Number.parseInt(input, 10);
      if (!Number.isInteger(index) || index < 1 || index > current.options.length) return;
      const option = current.options[index - 1];
      if (option !== undefined) respond(option.optionId);
    },
    { isActive: current !== undefined },
  );

  if (current === undefined) return null;

  const hidden = pending.length - 1;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={current.dangerous ? "red" : "yellow"}
      paddingX={1}
    >
      <Text bold color={current.dangerous ? "red" : "yellow"}>
        {current.dangerous ? "Permission required (dangerous)" : "Permission required"}
        {hidden > 0 ? ` (+${hidden} queued)` : ""}
      </Text>
      <Text wrap="wrap">{current.toolCall.title}</Text>
      <Text dimColor>
        {`kind: ${current.toolCall.kind}`}
        {current.toolCall.name === null ? "" : ` | tool: ${current.toolCall.name}`}
      </Text>
      {current.options.map((option, index) => (
        <Text key={option.optionId}>
          {`${index + 1}. ${option.name} (${option.kind})`}
        </Text>
      ))}
      <Text dimColor>1-{current.options.length} choose | Esc reject</Text>
    </Box>
  );
}
