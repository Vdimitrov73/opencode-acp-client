/**
 * Shell frame (docs/architecture.md 7.10; docs/research/tui-stack.md 8).
 *
 * Layout, top to bottom: Header, conversation area (supplied by the
 * composition root so T15 owns its contents), PermissionPrompt, InputBox,
 * StatusBar. The shell is self-contained: it imports only types + pure
 * projections, receives the conversation node as a prop and emits intents.
 *
 * Resize: ink 6 has no `useWindowSize`, so the component subscribes to
 * `stdout.on("resize")` and re-reads `stdout.columns` on every render.
 */

import { Box, Text, useStdout } from "ink";
import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  APP_NAME,
  deriveActivity,
  type ShellAppProps,
} from "../types.js";
import { Header } from "./Header.js";
import { InputBox } from "./InputBox.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { StatusBar } from "./StatusBar.js";

const DEFAULT_WIDTH = 80;
const DEFAULT_ROWS = 24;

export function ShellApp(props: ShellAppProps): ReactElement {
  const { stdout } = useStdout();
  const [width, setWidth] = useState(() => stdout.columns ?? DEFAULT_WIDTH);
  const [pendingCount, setPendingCount] = useState(
    () => props.permissions?.list().length ?? 0,
  );
  const resizeHandler = useRef(props.onResize);
  resizeHandler.current = props.onResize;

  useEffect(() => {
    const source = props.permissions ?? null;
    if (source === null) {
      setPendingCount(0);
      return;
    }
    setPendingCount(source.list().length);
    return source.subscribe(() => {
      setPendingCount(source.list().length);
    });
  }, [props.permissions]);

  useEffect(() => {
    const onResize = (): void => {
      const columns = stdout.columns ?? DEFAULT_WIDTH;
      setWidth(columns);
      resizeHandler.current?.(columns, stdout.rows ?? DEFAULT_ROWS);
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  const prompting = props.prompting ?? false;
  const activity = deriveActivity(props.view, prompting);
  // Pending permissions come from the manager subscription: the reducer never
  // populates ViewState.permissions (docs/debug/20261124-windows-tui.md B3).
  const hasPermission = pendingCount > 0;

  const handleSubmit = (text: string): void => {
    // `/quit` is a shell command, not a prompt.
    if (text.trim() === "/quit") {
      props.onQuit();
      return;
    }
    props.onSubmit(text);
  };

  return (
    <Box flexDirection="column">
      <Header
        view={props.view}
        prompting={prompting}
        appName={props.appName ?? APP_NAME}
        version={props.version ?? ""}
        width={width}
      />
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {props.conversationNode ?? <Text dimColor>conversation area</Text>}
      </Box>
      <PermissionPrompt source={props.permissions ?? null} />
      <InputBox
        onSubmit={handleSubmit}
        onCancel={props.onCancelTurn}
        onQuit={props.onQuit}
        busy={prompting}
        active={!hasPermission}
        terminal={props.terminal}
      />
      <StatusBar
        view={props.view}
        activity={activity}
        width={width}
        terminal={props.terminal}
      />
    </Box>
  );
}
