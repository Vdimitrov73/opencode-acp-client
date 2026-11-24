/**
 * Multiline editor built on ink's `useInput` raw mode
 * (docs/research/tui-stack.md 8; docs/architecture.md 7.10).
 *
 * Key map: Enter inserts a newline, Ctrl+Enter (Kitty) or Ctrl+S sends,
 * Esc cancels the in-flight turn (or clears the draft when idle),
 * Ctrl+C clears the draft, Ctrl+Q quits, Up/Down navigate in-memory history.
 * A bare Enter is never a submit: on a legacy win32 console Ctrl+Enter arrives
 * as a bare "\r", so win32 advertises and relies on Ctrl+S instead
 * (docs/debug/20261124-windows-tui.md B2).
 * The editor stays enabled while a turn is in flight; a submit attempt is
 * rejected with an inline notice instead of being queued twice.
 */

import { Box, Text, useInput } from "ink";
import { useRef, useState, type ReactElement } from "react";
import { inputPlaceholder, type InputBoxProps } from "../types.js";

const DEFAULT_HISTORY_LIMIT = 100;

export function InputBox(props: InputBoxProps): ReactElement {
  const historyLimit = props.historyLimit ?? DEFAULT_HISTORY_LIMIT;
  const [value, setValue] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const history = useRef<readonly string[]>([]);
  const draft = useRef("");

  const navigateHistory = (direction: -1 | 1): void => {
    const entries = history.current;
    if (direction === -1) {
      if (entries.length === 0) return;
      // History is newest-first: the first Up shows the most recent entry.
      const next =
        historyIndex === null ? 0 : Math.min(entries.length - 1, historyIndex + 1);
      if (historyIndex === null) draft.current = value;
      setHistoryIndex(next);
      setValue(entries[next] ?? "");
      return;
    }
    if (historyIndex === null) return;
    const next = historyIndex - 1;
    if (next < 0) {
      setHistoryIndex(null);
      setValue(draft.current);
      return;
    }
    setHistoryIndex(next);
    setValue(entries[next] ?? "");
  };

  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") {
        setValue("");
        setNotice(null);
        setHistoryIndex(null);
        return;
      }
      if (key.ctrl && input === "q") {
        props.onQuit();
        return;
      }
      if (key.escape) {
        setNotice(null);
        setHistoryIndex(null);
        if (props.busy) props.onCancel();
        else setValue("");
        return;
      }
      // Ctrl+Enter arrives as a Kitty CSI-u sequence; Ctrl+S is the send key
      // on terminals that cannot report Ctrl+Enter at all (legacy win32
      // conhost). A bare "\r" therefore stays a newline below.
      if (key.ctrl && (key.return || input === "s")) {
        if (props.busy) {
          setNotice("A prompt is in progress. Esc cancels it.");
          return;
        }
        const text = value.replace(/\s+$/, "");
        if (text.trim().length === 0) {
          setNotice("Type a message first.");
          return;
        }
        history.current = [text, ...history.current].slice(0, historyLimit);
        setValue("");
        setNotice(null);
        setHistoryIndex(null);
        props.onSubmit(text);
        return;
      }
      if (key.return) {
        setValue((current) => `${current}\n`);
        setNotice(null);
        setHistoryIndex(null);
        return;
      }
      if (key.upArrow) {
        navigateHistory(-1);
        return;
      }
      if (key.downArrow) {
        navigateHistory(1);
        return;
      }
      if (key.backspace || key.delete) {
        setValue((current) => current.slice(0, -1));
        setHistoryIndex(null);
        return;
      }
      if (key.ctrl || key.meta || key.tab || input.length === 0) return;
      // Escape sequences that reach here are not text; never echo them.
      if (input.startsWith("\u001B")) return;
      setValue((current) => current + input);
      setNotice(null);
      setHistoryIndex(null);
    },
    { isActive: props.active !== false },
  );

  const placeholder = props.placeholder ?? inputPlaceholder(props.terminal);
  const showDraft = value.length > 0;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={props.busy ? "yellow" : "gray"}
      paddingX={1}
    >
      <Box>
        <Text color={props.busy ? "yellow" : "gray"}>{"\u003E "}</Text>
        {showDraft ? (
          <Text wrap="wrap">
            {value}
            <Text color="cyan">|</Text>
          </Text>
        ) : (
          <Text dimColor>{placeholder}</Text>
        )}
      </Box>
      {notice !== null ? <Text color="red">{notice}</Text> : null}
    </Box>
  );
}
