/**
 * Conversation renderer: Ink `<Static>` for finalized messages plus a live tail.
 *
 * Finalized entries are append-only (docs/architecture.md 8, invariant 1), so
 * `<Static>` writes them to scrollback exactly once and Ink never re-renders
 * them. The streaming tail is a normal child and re-renders whenever the shell
 * hands in a new view; the shell throttles store notifications to 30-60 fps and
 * Ink runs with `incrementalRendering`, so no timer lives in this component
 * (deterministic tests, no leaked intervals).
 */

import { Box, Static, Text } from "ink";
import React from "react";

import type {
  ConversationView,
  MessageEntry,
  PlanEntry,
  StopReason,
} from "../../core/index.js";
import { MessageView } from "./MessageView.js";
import { PlanBlock } from "./PlanBlock.js";

export interface ConversationProps {
  readonly conversation: ConversationView;
  /** Live plan from the view state; plan segments inside messages still render. */
  readonly plan?: readonly PlanEntry[];
  /** Tool calls the shell wants expanded, keyed by toolCallId. */
  readonly expandedToolCalls?: ReadonlySet<string>;
  /** Terminal width for markdown layout. */
  readonly width?: number;
  /** Fallback dim stop line when the reducer did not append a system row. */
  readonly lastStopReason?: StopReason | null;
}

export function Conversation({
  conversation,
  plan,
  expandedToolCalls,
  width,
  lastStopReason,
}: ConversationProps): React.ReactElement {
  const finalized = conversation.finalized;
  const tail: MessageEntry | null = conversation.tail;
  const safePlan = Array.isArray(plan) ? plan : [];
  const lastFinalized = finalized[finalized.length - 1];
  const showStopLine =
    lastStopReason !== null &&
    lastStopReason !== undefined &&
    lastStopReason !== "end_turn" &&
    lastFinalized?.role !== "system";

  return (
    <Box flexDirection="column">
      {/*
        The view guarantees append-only storage; the cast only drops the
        readonly modifier because Ink's Static prop is typed as T[].
      */}
      <Static<MessageEntry> items={finalized as MessageEntry[]}>
        {(entry) => (
          <MessageView
            key={entry.id}
            entry={entry}
            expandedToolCalls={expandedToolCalls}
            width={width}
          />
        )}
      </Static>
      {tail !== null && tail !== undefined ? (
        <MessageView
          key={tail.id}
          entry={tail}
          expandedToolCalls={expandedToolCalls}
          width={width}
          live
        />
      ) : null}
      {safePlan.length > 0 ? <PlanBlock entries={safePlan} /> : null}
      {showStopLine ? <Text dimColor>{`stop: ${lastStopReason}`}</Text> : null}
    </Box>
  );
}
