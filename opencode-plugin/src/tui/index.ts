/**
 * TUI entry for opencode v2.4.1 (plan 20261125-vibe-live-activity, architecture
 * rev 2 sections 2.1/10.1).
 *
 * Resolved through the package's `exports["./tui"]` -> `dist/tui/index.js`, in
 * a runtime separate from the server entry (a throwing TUI entry leaves the
 * server plugin untouched, research/tui-api.md (h)). Imports here are limited
 * to `@opencode/plugin/tui` (host-rewritten), the shared RPC literal and local
 * files: no root `@opencode/plugin`, no process spawning, no network.
 *
 * Every registration is individually guarded so one failure degrades to a
 * toast instead of taking the plugin (or the TUI) down.
 */

import { Plugin } from "@opencode/plugin/tui";

import { createActivityClient, PANEL_NAME, type ActivityClient } from "./client.js";
import type { TuiContext } from "./context.js";
import { createPanelHandle, renderPanelSlot } from "./panel.js";

const TOGGLE_ID = `${PANEL_NAME}.toggle`;
const TOGGLE_TITLE = "Toggle Vibe activity panel";
const DEFAULT_KEYBIND = "ctrl+shift+v";

function readKeybind(context: TuiContext): string {
  const configured = context.options["keybind"];
  return typeof configured === "string" && configured.length > 0 ? configured : DEFAULT_KEYBIND;
}

function openPanel(context: TuiContext): boolean {
  try {
    return context.ui.panel.open(PANEL_NAME);
  } catch {
    return false;
  }
}

function togglePanel(context: TuiContext): void {
  const current = context.ui.panel.current();
  if (current !== undefined && current.name === PANEL_NAME) {
    // Local release only: this never cancels the invocation.
    context.ui.panel.close();
    return;
  }
  openPanel(context);
}

export default Plugin.define({
  id: PANEL_NAME,
  setup(context) {
    const cleanups: Array<() => void> = [];
    let active = true;
    const handle = createPanelHandle();

    const toast = (message: string): void => {
      try {
        context.ui.toast.show({
          title: "Vibe activity",
          message,
          variant: "warning",
        });
      } catch {
        // A toast failure must not turn a degraded registration into a crash.
      }
    };

    const attempt = (label: string, register: () => (() => void) | void): void => {
      try {
        const dispose = register();
        if (typeof dispose === "function") cleanups.push(dispose);
      } catch {
        toast(`${label} unavailable`);
      }
    };

    const client: ActivityClient = createActivityClient(context, {
      autoOpen: context.options["autoOpen"] !== false,
    });

    attempt("panel slot", () =>
      context.ui.slot({
        append: "session.panel",
        // Elements are created inside the render callback, never at module
        // scope; the claim ignores panels another plugin opened.
        render: (input) => renderPanelSlot(context, input, client, handle),
      }),
    );

    const keybind = readKeybind(context);
    attempt("key binding", () => {
      context.keymap.layer(() => ({
        mode: "global",
        enabled: () => active,
        commands: [
          {
            id: TOGGLE_ID,
            title: TOGGLE_TITLE,
            group: "Vibe",
            bind: keybind,
            palette: true,
            slash: { name: "vibe-activity" },
            run: () => {
              togglePanel(context);
            },
          },
        ],
      }));
    });

    attempt("panel keys", () => {
      context.keymap.layer(() => ({
        mode: "global",
        enabled: () => active,
        priority: 10,
        target: () => (handle.focused ? handle.renderable : null),
        commands: [
          {
            id: `${PANEL_NAME}.scroll.up`,
            bind: "up",
            run: () => {
              handle.scroll.up();
              handle.sync();
            },
          },
          {
            id: `${PANEL_NAME}.scroll.down`,
            bind: "down",
            run: () => {
              handle.scroll.down();
              handle.sync();
            },
          },
          {
            id: `${PANEL_NAME}.scroll.page-up`,
            bind: "pageup",
            run: () => {
              handle.scroll.pageUp();
              handle.sync();
            },
          },
          {
            id: `${PANEL_NAME}.scroll.page-down`,
            bind: "pagedown",
            run: () => {
              handle.scroll.pageDown();
              handle.sync();
            },
          },
          {
            id: `${PANEL_NAME}.scroll.home`,
            bind: "home",
            run: () => {
              handle.scroll.home();
              handle.sync();
            },
          },
          {
            id: `${PANEL_NAME}.scroll.end`,
            bind: "end",
            run: () => {
              handle.scroll.end();
              handle.sync();
            },
          },
          {
            id: `${PANEL_NAME}.select.previous`,
            bind: "[",
            run: () => {
              client.selectRelative(-1);
            },
          },
          {
            id: `${PANEL_NAME}.select.next`,
            bind: "]",
            run: () => {
              client.selectRelative(1);
            },
          },
          {
            id: `${PANEL_NAME}.close`,
            bind: "escape",
            run: () => {
              handle.close();
            },
          },
        ],
      }));
    });

    // Runtime conflict fallback (duplicate binds never throw; a higher-priority
    // layer wins the key). When another command owns the configured key, the
    // panel stays reachable through /vibe-activity, the palette and
    // keymap.dispatch(TOGGLE_ID); the panel notes the conflict.
    void Promise.resolve().then(() => {
      if (!active) return;
      try {
        const owner = context.keymap
          .active()
          .find((entry) => entry.key === keybind && entry.title !== undefined);
        if (owner !== undefined && owner.title !== TOGGLE_TITLE) {
          client.setKeybindConflict(true);
          toast(`${keybind} is already bound; use /vibe-activity`);
        }
      } catch {
        // Conflict inspection is best-effort only.
      }
    });

    return () => {
      active = false;
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          // Unload continues even when one registration refuses to release.
        }
      }
      client.dispose();
      handle.renderable = null;
      handle.focused = false;
    };
  },
});
