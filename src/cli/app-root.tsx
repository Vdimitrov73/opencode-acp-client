/**
 * Ink root for TUI mode (composition detail of task T16).
 *
 * Kept in src/cli so src/app.ts stays a plain .ts module (no JSX) and the Ink
 * runtime is only loaded when a real terminal is available. The component is a
 * pure projection: it reads the state store through `useSyncExternalStore`,
 * renders the shell plus the conversation, and forwards intents upward.
 */

import { useSyncExternalStore, type ReactElement } from "react";
import type { Unsubscribe } from "../core/types.js";
import type { PermissionManager } from "../permissions/index.js";
import type { StateStore } from "../state/index.js";
import { Conversation } from "../tui/conversation/Conversation.js";
import { ShellApp } from "../tui/shell/App.js";

/** Minimal external store for the "a prompt is in flight" flag. */
export interface ActivitySource {
  subscribe(listener: () => void): Unsubscribe;
  isPrompting(): boolean;
}

export interface AppRootProps {
  readonly store: StateStore;
  readonly permissions: PermissionManager;
  readonly activity: ActivitySource;
  readonly appName: string;
  readonly version: string;
  readonly onSubmit: (text: string) => void;
  readonly onCancelTurn: () => void;
  readonly onQuit: () => void;
}

export function AppRoot(props: AppRootProps): ReactElement {
  const view = useSyncExternalStore(props.store.subscribe, props.store.getState);
  const prompting = useSyncExternalStore(props.activity.subscribe, props.activity.isPrompting);

  return (
    <ShellApp
      view={view}
      conversationNode={
        <Conversation
          conversation={view.conversation}
          plan={view.plan}
          lastStopReason={view.lastStopReason}
        />
      }
      permissions={props.permissions}
      appName={props.appName}
      version={props.version}
      prompting={prompting}
      onSubmit={props.onSubmit}
      onCancelTurn={props.onCancelTurn}
      onQuit={props.onQuit}
    />
  );
}
