/**
 * Public surface of the conversation renderer (component 9, part 2).
 * The shell (T14) composes this with the header, input box and status bar.
 */

export { Conversation, type ConversationProps } from "./Conversation.js";
export { MessageView, type MessageViewProps } from "./MessageView.js";
export { ToolCallView, type ToolCallViewProps } from "./ToolCallView.js";
export { DiffBlock, type DiffBlockProps } from "./DiffBlock.js";
export { PlanBlock, type PlanBlockProps } from "./PlanBlock.js";
export {
  DEFAULT_MARKDOWN_WIDTH,
  MAX_CACHED_MARKDOWN,
  MAX_DIFF_LINES,
  MAX_RAW_VALUE_CHARS,
  clearMarkdownCache,
  formatValue,
  renderCode,
  renderDiff,
  renderMarkdown,
  renderMarkdownCached,
} from "./render.js";
export { sanitizeText, stripAnsi, truncateText } from "./sanitize.js";
