/**
 * Shared prop types and pure view-mapping helpers for the TUI shell
 * (docs/architecture.md 7.10, 8; docs/research/tui-stack.md 8).
 *
 * This module contains no business logic and performs no I/O: connection
 * labels, activity and session labels are projections of the frozen
 * `ViewState`, so components stay declarative and testable.
 */

import type { ReactNode } from "react";
import type {
  PendingPermission,
  PermissionAnswer,
  PermissionOutcome,
} from "../core/permissions.js";
import type { ConnectionStatus, ViewState } from "../core/state.js";
import type { Unsubscribe } from "../core/types.js";
import type { PermissionManagerEvent } from "../permissions/index.js";

export const APP_NAME = "opencode-acp-client";

/** One line of shell activity, derived from the view model plus local state. */
export type TuiActivity = "idle" | "prompting" | "waiting-permission" | "connecting";

export type ConnectionLabel = "disconnected" | "connecting" | "connected" | "error";

export interface ConnectionDisplay {
  readonly label: ConnectionLabel;
  readonly detail: string | null;
}

/** Maps the ACP client status onto the four user-facing states. */
export function describeConnection(
  status: ConnectionStatus,
  detail: string | null = null,
): ConnectionDisplay {
  switch (status) {
    case "ready":
      return { label: "connected", detail };
    case "idle":
    case "starting":
    case "initializing":
      return { label: "connecting", detail };
    case "closing":
    case "closed":
      return { label: "disconnected", detail };
    case "failed":
      return { label: "error", detail };
    default:
      return { label: "disconnected", detail };
  }
}

/**
 * Activity priority: a pending permission prompt owns the keyboard, then an
 * in-flight turn, then the connection startup.
 */
export function deriveActivity(view: ViewState, prompting: boolean): TuiActivity {
  if (view.permissions.length > 0) return "waiting-permission";
  if (prompting) return "prompting";
  const { status } = view.connection;
  if (status === "idle" || status === "starting" || status === "initializing") {
    return "connecting";
  }
  return "idle";
}

/** Short stable session reference for one-line chrome. */
export function shortId(id: string | null, length = 8): string | null {
  if (id === null || id.length === 0) return null;
  return id.length <= length ? id : id.slice(0, length);
}

export type SessionStatusLabel = "no session" | "prompting" | "waiting permission";

/** Header/status-bar session text: id when idle, state words otherwise. */
export function sessionLabel(view: ViewState, prompting: boolean): string {
  if (view.permissions.length > 0) return "waiting permission";
  if (prompting) return "prompting";
  return shortId(view.activeSessionId) ?? "no session";
}

/** Middle truncation keeps both the drive/root and the project leaf visible. */
export function truncateMiddle(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (text.length <= maxWidth) return text;
  if (maxWidth <= 3) return text.slice(0, maxWidth);
  const keep = maxWidth - 3;
  const headLength = Math.ceil(keep / 2);
  const tailLength = keep - headLength;
  const head = text.slice(0, headLength);
  const tail = tailLength > 0 ? text.slice(text.length - tailLength) : "";
  return `${head}...${tail}`;
}

/**
 * The slice of `PermissionManager` the shell needs. `PermissionManager`
 * satisfies it structurally, so tests can supply a fake event source.
 */
export interface PermissionPromptSource {
  list(): readonly PendingPermission[];
  answer(id: string, answer: PermissionAnswer): PermissionOutcome;
  subscribe(listener: (event: PermissionManagerEvent) => void): Unsubscribe;
}

export interface HeaderProps {
  readonly view: ViewState;
  readonly prompting: boolean;
  readonly appName: string;
  readonly version: string;
  /** Terminal width; passed down so truncation is a pure render decision. */
  readonly width?: number;
}

export interface InputBoxProps {
  readonly onSubmit: (text: string) => void;
  /** Esc while a turn is in flight. */
  readonly onCancel: () => void;
  /** Ctrl+Q. */
  readonly onQuit: () => void;
  readonly busy: boolean;
  /** False while a permission prompt owns the keyboard. */
  readonly active?: boolean;
  readonly placeholder?: string;
  readonly historyLimit?: number;
}

export interface StatusBarProps {
  readonly view: ViewState;
  readonly activity: TuiActivity;
  readonly width?: number;
}

export interface PermissionPromptProps {
  readonly source: PermissionPromptSource | null;
}

export interface ShellAppProps {
  readonly view: ViewState;
  /** Conversation area supplied by the composition root (T15 owns it). */
  readonly conversationNode?: ReactNode;
  readonly permissions?: PermissionPromptSource | null;
  readonly appName?: string;
  readonly version?: string;
  /** True while `session/prompt` is outstanding. */
  readonly prompting?: boolean;
  readonly onSubmit: (text: string) => void;
  readonly onCancelTurn: () => void;
  readonly onQuit: () => void;
  readonly onResize?: (columns: number, rows: number) => void;
}

/**
 * Render options T16 passes to ink. Ctrl+C is handled by the editor (clear
 * input), so ink must not exit on it; Ctrl+Q and `/quit` quit instead.
 * `incrementalRendering` avoids full-screen flicker while streaming.
 */
export const TUI_RENDER_OPTIONS = Object.freeze({
  incrementalRendering: true,
  exitOnCtrlC: false,
} as const);
