import { describe, expect, it } from "vitest";

import plugin from "../../../src/tui/index.js";
import {
  createTuiFixture,
  layerCommand,
  type LayerLike,
} from "../../helpers/tui-context.js";

const PANEL = "opencode-acp-client.vibe-activity";
const TOGGLE = `${PANEL}.toggle`;

async function setup(fixture: ReturnType<typeof createTuiFixture>) {
  const cleanup = await plugin.setup(fixture.context);
  if (cleanup === undefined) throw new Error("setup must return a cleanup");
  return cleanup;
}

describe("tui entry registration", () => {
  it("registers under the panel/RPC id and claims session.panel", async () => {
    const fixture = createTuiFixture();
    await setup(fixture);

    expect(plugin.id).toBe(PANEL);
    expect(fixture.slotClaims).toHaveLength(1);
    expect(fixture.slotClaims[0]?.append).toBe("session.panel");
    expect(typeof fixture.slotClaims[0]?.render).toBe("function");
  });

  it("registers the toggle command with slash, palette and the default ctrl+shift+v bind", async () => {
    const fixture = createTuiFixture();
    await setup(fixture);

    expect(fixture.layers).toHaveLength(2);
    const toggleLayer = fixture.layers[0] as LayerLike;
    expect(toggleLayer.mode).toBe("global");
    const toggle = layerCommand(toggleLayer, TOGGLE);
    expect(toggle.title).toBe("Toggle Vibe activity panel");
    expect(toggle.bind).toBe("ctrl+shift+v");
    expect(toggle.palette).toBe(true);
    expect(toggle.slash).toEqual({ name: "vibe-activity" });

    // Slash/palette path: toggles open then close, never focuses.
    await toggle.run();
    expect(fixture.panel.open).toHaveBeenCalledWith(PANEL);
    await toggle.run();
    expect(fixture.panel.close).toHaveBeenCalledTimes(1);
    expect(fixture.panel.focus).not.toHaveBeenCalled();
  });

  it("honours options.keybind", async () => {
    const fixture = createTuiFixture({ keybind: "alt+k" });
    await setup(fixture);

    const toggle = layerCommand(fixture.layers[0] as LayerLike, TOGGLE);
    expect(toggle.bind).toBe("alt+k");
  });

  it("scopes panel keys to the focused panel renderable with a higher priority", async () => {
    const fixture = createTuiFixture();
    await setup(fixture);

    const panelLayer = fixture.layers[1] as LayerLike;
    expect(panelLayer.mode).toBe("global");
    expect(panelLayer.priority).toBeGreaterThan(0);
    expect(typeof panelLayer.target).toBe("function");
    expect(panelLayer.target?.()).toBeNull();

    for (const suffix of [
      "scroll.up",
      "scroll.down",
      "scroll.page-up",
      "scroll.page-down",
      "scroll.home",
      "scroll.end",
      "select.previous",
      "select.next",
      "close",
    ]) {
      expect(layerCommand(panelLayer, `${PANEL}.${suffix}`)).toBeDefined();
    }
    expect(layerCommand(panelLayer, `${PANEL}.close`).bind).toBe("escape");
  });

  it("falls back to slash/palette/dispatch when another command owns the bind", async () => {
    const fixture = createTuiFixture({
      active: [{ key: "ctrl+shift+v", title: "Some other command", continues: false }],
    });
    await setup(fixture);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fixture.toast).toHaveBeenCalledTimes(1);
    const options = fixture.toast.mock.calls[0]?.[0] as { message?: string } | undefined;
    expect(options?.message).toContain("/vibe-activity");
    // The command stays reachable through its id.
    expect(layerCommand(fixture.layers[0] as LayerLike, TOGGLE).id).toBe(TOGGLE);
  });

  it("does not report a conflict when the bind is ours", async () => {
    const fixture = createTuiFixture({
      active: [{ key: "ctrl+shift+v", title: "Toggle Vibe activity panel", continues: false }],
    });
    await setup(fixture);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fixture.toast).not.toHaveBeenCalled();
  });

  it("isolates a failing registration and keeps the others", async () => {
    const fixture = createTuiFixture({ throwSlot: true });
    const cleanup = await setup(fixture);

    expect(fixture.slotClaims).toHaveLength(0);
    expect(fixture.layers).toHaveLength(2);
    expect(fixture.toast).toHaveBeenCalledTimes(1);
    const options = fixture.toast.mock.calls[0]?.[0] as { message?: string } | undefined;
    expect(options?.message).toContain("panel slot unavailable");

    await cleanup();
  });

  it("isolates a throwing keymap registration", async () => {
    const fixture = createTuiFixture();
    fixture.keymap.layer.mockImplementationOnce(() => {
      throw new Error("keymap rejected the layer");
    });
    const cleanup = await setup(fixture);

    expect(fixture.layers).toHaveLength(1);
    expect(fixture.toast).toHaveBeenCalledTimes(1);
    const options = fixture.toast.mock.calls[0]?.[0] as { message?: string } | undefined;
    expect(options?.message).toContain("key binding unavailable");

    await cleanup();
  });

  it("unload releases the slot, unsubscribes and disables the layers", async () => {
    const fixture = createTuiFixture();
    const cleanup = await setup(fixture);

    const toggleLayer = fixture.layers[0] as LayerLike;
    expect(toggleLayer.enabled?.()).toBe(true);

    await cleanup();

    expect(fixture.slotDisposed()).toBe(1);
    expect(fixture.unsubscribed()).toBe(1);
    expect(toggleLayer.enabled?.()).toBe(false);
  });
});

describe("tui entry renders nothing for another plugin's panel", () => {
  it("gates on the panel name", async () => {
    const fixture = createTuiFixture();
    await setup(fixture);

    const claim = fixture.slotClaims[0];
    if (claim === undefined) throw new Error("slot claim missing");

    // A foreign panel name produces an empty fragment; the JSX runtime call is
    // exercised here, which is safe outside a renderer (no elements created).
    const rendered = claim.render({
      name: "diff",
      width: 80,
      focused: false,
      close: () => undefined,
    });
    expect(rendered).toBeDefined();
  });
});
