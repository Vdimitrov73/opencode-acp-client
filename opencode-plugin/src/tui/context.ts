/**
 * Type derivations for the host TUI surface.
 *
 * `@opencode/plugin/tui` exports `Plugin` (and the context provider) but not
 * the `Context`/`PanelInput` type names, so the entry derives them from the
 * public `Plugin.define` signature instead of importing a private declaration.
 * Type-only file: no runtime import.
 */

import type { Plugin } from "@opencode/plugin/tui";

export type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

/** The fields the panel uses from the `session.panel` slot input. */
export interface PanelInput {
  readonly name: string;
  readonly width: number;
  readonly focused: boolean;
  readonly close: () => void;
}
