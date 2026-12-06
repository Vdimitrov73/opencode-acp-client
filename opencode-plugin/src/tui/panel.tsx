/**
 * Solid panel component for the `session.panel` slot (architecture.md rev 2
 * sections 10.1/10.2).
 *
 * Elements are created only inside the component/render path: calling the JSX
 * runtime at module scope throws "No renderer found" in the 2.4.1 TUI host
 * (research/tui-api.md (b)).
 *
 * The panel is read-only. Its only host mutations are scroll adjustments and a
 * local close (`panel.close()` releases this plugin's panel; it never cancels
 * Vibe). Rendering logic lives in `view.ts` so it is testable without a
 * terminal.
 */

import type { ScrollBoxRenderable } from "@opentui/core";
import type { JSX } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, onCleanup, onMount } from "solid-js";

import type { ActivityClient } from "./client.js";
import { PANEL_NAME } from "./client.js";
import type { PanelInput, TuiContext } from "./context.js";
import { ScrollController } from "./scroll.js";
import { buildPanelView, closePanel } from "./view.js";

export interface PanelHandle {
  renderable: ScrollBoxRenderable | null;
  focused: boolean;
  readonly scroll: ScrollController;
  /** Last offset pushed to the host; `undefined` forces the next push. */
  syncedOffset: number | undefined;
  /** Pushes the controller position to the host renderable. */
  sync: () => void;
  /** Local panel release; never cancels the invocation. */
  close: () => void;
}

export function createPanelHandle(): PanelHandle {
  return {
    renderable: null,
    focused: false,
    scroll: new ScrollController(),
    syncedOffset: undefined,
    sync: () => undefined,
    close: () => undefined,
  };
}

/**
 * Pushes the scroll offset to the host only when it changed since the last push
 * (one host relayout per broadcast frame was a dominant per-event cost). The
 * offset is remembered per renderable, so a freshly mounted element still gets
 * positioned.
 */
export function syncScroll(handle: PanelHandle, renderable: ScrollBoxRenderable | null): void {
  if (renderable === null) return;
  const offset = handle.scroll.position();
  if (handle.syncedOffset === offset) return;
  handle.syncedOffset = offset;
  renderable.scrollTo(offset);
}

export interface PanelProps {
  readonly context: Pick<TuiContext, "renderer">;
  readonly panel: PanelInput;
  readonly client: ActivityClient;
  readonly handle: PanelHandle;
}

/**
 * Slot render helper: called from the slot claim's render (never at module
 * scope), returns a fragment for panels owned by another plugin.
 */
export function renderPanelSlot(
  context: TuiContext,
  panel: PanelInput,
  client: ActivityClient,
  handle: PanelHandle,
): JSX.Element {
  if (panel.name !== PANEL_NAME) return <></>;
  return <Panel context={context} panel={panel} client={client} handle={handle} />;
}

export function Panel(props: PanelProps): JSX.Element {
  const [state, setState] = createSignal(props.client.state());

  onMount(() => {
    const unsubscribe = props.client.subscribe(() => setState(props.client.state()));
    onCleanup(unsubscribe);
  });

  onCleanup(() => {
    props.handle.renderable = null;
    props.handle.syncedOffset = undefined;
    props.handle.focused = false;
  });

  createEffect(() => {
    props.handle.focused = props.panel.focused;
  });

  createEffect(() => {
    props.handle.close = () => closePanel(props.panel);
    props.handle.sync = () => syncScroll(props.handle, props.handle.renderable);
  });

  const view = createMemo(() => {
    const current = state();
    const model = current.selected;
    if (model === undefined) {
      return {
        compact: props.panel.width < 60,
        lines: ["Vibe activity", "No Vibe invocation yet.", "", "/vibe-activity toggles this panel"],
        footer: "/vibe-activity toggle",
      };
    }
    return buildPanelView(model, {
      width: props.panel.width,
      now: Date.now(),
      invocations: current.invocations,
      historyExpired: current.historyExpired,
      keybindConflict: current.keybindConflict,
    });
  });

  createEffect(() => {
    const current = view();
    const viewport = Math.max(3, Math.floor(props.context.renderer.height) - 3);
    props.handle.scroll.setViewport(viewport);
    props.handle.scroll.setTotal(current.lines.length);
    props.handle.sync();
  });

  return (
    <box flexDirection="column" flexGrow={1} paddingLeft={1} paddingRight={1}>
      <scrollbox
        ref={(el: ScrollBoxRenderable) => {
          props.handle.renderable = el;
          // A new element carries its own scroll offset: force the next push.
          props.handle.syncedOffset = undefined;
          props.handle.sync();
        }}
        flexGrow={1}
        scrollX={false}
        scrollY={true}
      >
        <For each={view().lines}>{(line) => <text>{line}</text>}</For>
      </scrollbox>
      <text>{view().footer}</text>
    </box>
  );
}
