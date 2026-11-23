/**
 * Renders one finalized or streaming MessageEntry as inert terminal rows.
 *
 * Memoized: finalized entries are immutable, so React skips them unless the
 * expansion set or width changes. Markdown for finalized segments is served
 * from the bounded cache in render.ts; the streaming tail re-parses on every
 * view change (small, and throttled by the shell above at 30-60 fps).
 *
 * Every agent string is sanitized; malformed segments degrade to dim
 * placeholders instead of throwing.
 */

import { Box, Text } from "ink";
import React from "react";

import type {
  DiffSegment,
  ErrorSegment,
  MessageEntry,
  MessageRole,
  NoticeSegment,
  PlanSegment,
  ReasoningSegment,
  Segment,
  TextSegment,
  ToolCallSegment,
  UnknownSegment,
} from "../../core/index.js";
import { DiffBlock } from "./DiffBlock.js";
import { PlanBlock } from "./PlanBlock.js";
import { renderMarkdown, renderMarkdownCached } from "./render.js";
import { sanitizeText } from "./sanitize.js";
import { ToolCallView } from "./ToolCallView.js";

const ROLE_LABELS: Readonly<Record<MessageRole, string>> = {
  user: "user",
  agent: "assistant",
  thought: "thinking",
  system: "system",
};

const EMPTY_EXPANSIONS: ReadonlySet<string> = new Set<string>();

export interface MessageViewProps {
  readonly entry: MessageEntry;
  readonly expandedToolCalls?: ReadonlySet<string>;
  readonly width?: number;
  /** True only for the streaming tail: skip the finalized-text cache. */
  readonly live?: boolean;
}

interface SegmentViewProps {
  readonly segment: Segment;
  readonly entryId: string;
  readonly role: MessageRole;
  readonly live: boolean;
  readonly width: number;
  readonly expandedToolCalls: ReadonlySet<string>;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function textSegment(segment: TextSegment, props: SegmentViewProps): React.ReactElement {
  const text = asString(segment.text);
  if (props.role === "user") {
    return <Text color="cyan">{`> ${sanitizeText(text)}`}</Text>;
  }
  const rendered = props.live
    ? renderMarkdown(text, props.width)
    : renderMarkdownCached(`${props.entryId}:${asString(segment.id)}`, text, props.width);
  return (
    <Box flexDirection="column">
      <Text>{rendered}</Text>
      {segment.truncated === true ? <Text dimColor>{"(text truncated)"}</Text> : null}
    </Box>
  );
}

function SegmentView(props: SegmentViewProps): React.ReactElement {
  const { segment } = props;
  const candidate: unknown = segment;
  if (typeof candidate !== "object" || candidate === null) {
    // A damaged snapshot (null or a primitive where a segment belongs).
    return <Text dimColor>{`unrenderable segment (${typeof candidate})`}</Text>;
  }
  switch (segment.kind) {
    case "text":
      return textSegment(segment, props);
    case "reasoning": {
      const reasoning = segment as ReasoningSegment;
      return <Text dimColor italic>{sanitizeText(asString(reasoning.text))}</Text>;
    }
    case "toolcall": {
      const toolCall = segment as ToolCallSegment;
      const id = asString(toolCall.toolCallId);
      return (
        <ToolCallView
          segment={toolCall}
          expanded={id.length > 0 && props.expandedToolCalls.has(id)}
        />
      );
    }
    case "diff":
      return <DiffBlock segment={segment as DiffSegment} />;
    case "plan": {
      const plan = segment as PlanSegment;
      const entries: unknown = plan.entries;
      return <PlanBlock entries={Array.isArray(entries) ? plan.entries : []} />;
    }
    case "error": {
      const error = segment as ErrorSegment;
      const code = typeof error.code === "number" ? ` (${error.code})` : "";
      const fatal = error.fatal === true ? " [fatal]" : "";
      return (
        <Text color="red">{`error${code}${fatal}: ${sanitizeText(asString(error.message))}`}</Text>
      );
    }
    case "notice": {
      const notice = segment as NoticeSegment;
      const severity = asString(notice.severity, "info");
      const description =
        typeof notice.description === "string" ? sanitizeText(notice.description) : "";
      return (
        <Box flexDirection="column">
          <Text color="yellow" dimColor>
            {`notice [${severity}] ${sanitizeText(asString(notice.title))}`}
          </Text>
          {description.length > 0 ? <Text dimColor>{description}</Text> : null}
        </Box>
      );
    }
    case "unknown": {
      const unknown = segment as UnknownSegment;
      return <Text dimColor>{`unknown update (${sanitizeText(asString(unknown.tag, "?"))})`}</Text>;
    }
    default: {
      // A malformed or newer-than-type snapshot: surface it, never drop or throw.
      const tag: unknown = (segment as { readonly kind?: unknown }).kind;
      return <Text dimColor>{`unrenderable segment (${sanitizeText(asString(tag, "?"))})`}</Text>;
    }
  }
}

function MessageViewImpl(props: MessageViewProps): React.ReactElement {
  const { entry } = props;
  const role = entry.role;
  const segments: unknown = entry.segments;
  const list = Array.isArray(segments) ? (segments as readonly Segment[]) : [];
  const expanded = props.expandedToolCalls ?? EMPTY_EXPANSIONS;
  const width = props.width ?? 80;
  const label = ROLE_LABELS[role] ?? "message";
  return (
    <Box flexDirection="column" marginBottom={1}>
      {role === "user" ? null : <Text dimColor>{label}</Text>}
      {list.map((segment, index) => (
        <SegmentView
          key={`${asString(entry.id)}:${asString(segment?.id, String(index))}`}
          segment={segment}
          entryId={asString(entry.id)}
          role={role}
          live={props.live === true}
          width={width}
          expandedToolCalls={expanded}
        />
      ))}
      {typeof entry.stopReason === "string" && entry.stopReason !== "end_turn" ? (
        <Text dimColor>{`(turn ended: ${entry.stopReason})`}</Text>
      ) : null}
    </Box>
  );
}

export const MessageView = React.memo(MessageViewImpl);
