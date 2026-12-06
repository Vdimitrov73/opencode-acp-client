/**
 * Real OpenCode loading proof for the dual server + TUI plugin (w7,
 * architecture.md rev 2 section 2.6; research/tui-api.md (f) and (h)). The
 * asserted server version is read from the installed binary (`--version`), so
 * the suite follows the host's in-place updates instead of pinning one release.
 *
 * Two throwaway projects are booted with full env isolation:
 * - healthy: the plugin package, the server driver probe and the observation
 *   probe are declared project-locally; the real TUI is run under a bounded pty
 *   (`script -qec`, `OTUI_DUMP_CAPTURES=true`) against a real `serve`.
 * - broken TUI entry: a copy whose `exports["./tui"]` module throws at import.
 *   The same package's server entry must still load, the tool id must stay
 *   exactly `delegate_to_mistral_vibe`, the RPC must still answer, and the host
 *   must log `WARN stage=read` for the broken entry while every other plugin
 *   (the healthy probe) keeps running.
 *
 * Evidence sources: the observation probe's JSONL (tui runtime, keymap,
 * panel, data.on, tool ids), the pty typescript (rendered panel text), and
 * opencode.log (the host's failure-isolation WARN). The user's real global
 * config md5 is asserted unchanged; no model prompt is sent; both servers are
 * stopped and their ports asserted closed.
 *
 * Timeouts are raised here only (one hook boots two servers and two pty runs);
 * all other suites keep the 30 s default.
 */

import "./helpers/promise-compat.js";

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpenCode } from "@opencode/client/promise";

import { VIBE_ACTIVITY_RPC_ID } from "../../src/rpc.js";
import {
  authHeaders,
  binaryVersion,
  createWorkspace,
  GLOBAL_CONFIG,
  md5Of,
  majorVersion,
  portIsClosed,
  ptyText,
  readJsonl,
  removeWorkspace,
  runPtyTui,
  startServe,
  stopServe,
  SUPPORTED_MAJOR,
  waitFor,
  workspacePort,
  type ServeHandle,
  type Workspace,
} from "./helpers/live-harness.js";
import { copyPluginPackage, writeProjectConfig } from "./helpers/probe-packages.js";

const TOOL_ID = "delegate_to_mistral_vibe";
const PANEL_NAME = VIBE_ACTIVITY_RPC_ID;
const BOOM = "w7-tui-boom-import";

interface ProbeEntry {
  readonly ev: string;
  readonly [key: string]: unknown;
}

interface ToolEntry {
  readonly ev?: string;
  readonly ids?: string[];
}

interface Scenario {
  readonly workspace: Workspace;
  readonly serve: ServeHandle;
  readonly ptyPath: string;
  readonly probeLog: string;
  readonly tuiLog: string;
  readonly opencodeLog: string;
  readonly pluginDir: string;
}

interface BootOptions {
  readonly name: string;
  readonly offset: number;
  readonly brokenTui?: boolean;
}

async function bootScenario(options: BootOptions): Promise<Scenario> {
  const workspace = createWorkspace(options.name);
  const packages = copyPluginPackage(workspace, {
    brokenTui: options.brokenTui === true,
    boomMessage: BOOM,
  });
  writeProjectConfig(workspace, [
    // The driver registers first so the plugin's own registration is the last
    // one for the shared id and therefore serves the method calls.
    { package: packages.driver },
    { package: packages.plugin, options: { concurrency: 1, autoOpen: false } },
    { package: packages.cmdprobe },
  ]);

  const probeLog = join(workspace.root, "probe.jsonl");
  const tuiLog = join(workspace.root, "tui-probe.jsonl");
  const env = { W7_LOG: probeLog, W7_TUI_LOG: tuiLog };

  const serve = await startServe(workspace, workspacePort(options.offset), env);
  startedServes.push(serve);
  const scenario: Scenario = {
    workspace,
    serve,
    ptyPath: join(workspace.root, "pty.log"),
    probeLog,
    tuiLog,
    opencodeLog: join(workspace.data, "opencode", "log", "opencode.log"),
    pluginDir: packages.plugin,
  };

  const client = OpenCode.make({
    baseUrl: serve.url,
    headers: authHeaders(),
  });
  const locationRef = { location: { directory: workspace.project } };
  // Location services boot lazily on the first location-scoped request; the
  // plugin entries load as part of that boot.
  await client.location.get(locationRef);
  // The plugin's tool registration is the server-side "entry loaded" proof;
  // the probe logs a snapshot a few seconds after setup.
  await waitFor(
    () => toolIdsFrom(scenario).some((ids) => ids.includes(TOOL_ID)),
    90_000,
    `the server entry to register ${TOOL_ID} (probe log: ${JSON.stringify(
      readJsonl(scenario.probeLog),
    )}, serve log: ${serve.output()})`,
  );

  const session = await client.session.create({
    title: "w7 loading",
    location: { directory: workspace.project },
  });
  const pty = await runPtyTui(workspace, serve.url, session.id, {
    ptyPath: scenario.ptyPath,
    env,
    timeoutSeconds: 40,
  });
  if (pty.code !== 0 && pty.code !== 124) {
    throw new Error(`the pty TUI failed (${pty.code}): ${pty.stderr}`);
  }
  await waitFor(
    () =>
      readJsonl<ProbeEntry>(scenario.tuiLog).some(
        (entry) => entry.ev === "data-on-seen",
      ),
    20_000,
    `the TUI probe to finish (tui log: ${JSON.stringify(
      readJsonl(scenario.tuiLog),
    )}, pty text tail: ${ptyText(scenario.ptyPath).slice(-2_000)})`,
  );
  return scenario;
}

function toolIdsFrom(scenario: Scenario): string[][] {
  return readJsonl<ToolEntry>(scenario.probeLog)
    .filter((entry) => entry.ev === "tools" && Array.isArray(entry.ids))
    .map((entry) => entry.ids as string[]);
}

function tuiEntries(scenario: Scenario): ProbeEntry[] {
  return readJsonl<ProbeEntry>(scenario.tuiLog);
}

function lastSnapshots(scenario: Scenario): string[] {
  const snapshots = toolIdsFrom(scenario);
  return snapshots[snapshots.length - 1] ?? [];
}

let healthy: Scenario;
let broken: Scenario;
let globalConfigBefore = "";
/** Version of the binary the suite is actually driving (host updates in place). */
let hostVersion = "";
/** Every serve started here, so a failed boot cannot leak a listener. */
const startedServes: ServeHandle[] = [];

beforeAll(async () => {
  globalConfigBefore = md5Of(GLOBAL_CONFIG);
  hostVersion = binaryVersion();
  // Only the major version is gated, so any OpenCode v2 release (either host
  // connection) drives this suite; v1/v3 would exercise an unsupported API.
  expect(majorVersion(hostVersion)).toBe(SUPPORTED_MAJOR);
  healthy = await bootScenario({ name: "loading-activity", offset: 0 });
  broken = await bootScenario({
    name: "loading-activity-broken-tui",
    offset: 1,
    brokenTui: true,
  });
}, 300_000);

afterAll(async () => {
  for (const scenario of [healthy, broken]) {
    if (scenario === undefined) continue;
    removeWorkspace(scenario.workspace);
  }
  for (const serve of startedServes.splice(0)) {
    await stopServe(serve);
    expect(await portIsClosed(serve.port)).toBe(true);
  }
}, 120_000);

describe("dual server + TUI entry loading (installed opencode)", () => {
  it("loads the TUI entry, panel claim, /vibe-activity slash and exact tool id", async () => {
    const entries = tuiEntries(healthy);
    expect(entries.some((entry) => entry.ev === "tui-probe-setup")).toBe(true);

    const info = entries.find((entry) => entry.ev === "server-info");
    expect(info?.["ok"]).toMatchObject({ version: hostVersion });

    // Real RPC round trip from the TUI runtime against the real server.
    const handshake = entries.find((entry) => entry.ev === "handshake");
    expect(handshake?.["ok"]).toMatchObject({ ok: true, plugin: PANEL_NAME });

    // The plugin's own TUI entry registered the toggle + slash.
    const commands = entries.find((entry) => entry.ev === "commands");
    expect(commands?.["ours"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "opencode-acp-client.vibe-activity.toggle",
          title: "Toggle Vibe activity panel",
          slash: "vibe-activity",
          bind: "ctrl+shift+v",
        }),
      ]),
    );

    expect(entries.find((entry) => entry.ev === "route")).toMatchObject({
      type: "session",
    });

    // The slot claim is live and renders our panel for the opened name.
    expect(entries.find((entry) => entry.ev === "panel-open")).toMatchObject({
      opened: true,
      current: { name: PANEL_NAME },
    });

    // ctx.data.on("rpc.<id>.activity") received both seeded events.
    const seen = entries.find((entry) => entry.ev === "data-on-seen");
    expect(seen?.["types"]).toEqual([
      `rpc.${PANEL_NAME}.activity`,
      `rpc.${PANEL_NAME}.activity`,
    ]);

    // The rendered pty proves the panel component ran, not just opened.
    const text = ptyText(healthy.ptyPath);
    expect(text).toContain("Vibe activity");
    expect(text).toContain("No Vibe invocation yet.");
    expect(text).toContain("/vibe-activity");

    // Exactly the plain tool id, with no namespaced variant anywhere.
    const ids = lastSnapshots(healthy);
    const matches = ids.filter((id) => id.includes(TOOL_ID));
    expect(matches).toEqual([TOOL_ID]);
    expect(ids.some((id) => id.endsWith(`_${TOOL_ID}`) && id !== TOOL_ID)).toBe(false);

    // A live OpenCode session on the same host can rewrite this file on its
    // own; the fingerprint in the message makes that distinguishable from a
    // leak in these isolated runs.
    expect(
      md5Of(GLOBAL_CONFIG),
      `${GLOBAL_CONFIG} changed while this file ran (external writer?)`,
    ).toBe(globalConfigBefore);
  }, 60_000);

  it("isolates a throwing TUI entry while the server entry, tool and RPC stay alive", () => {
    const ids = lastSnapshots(broken);
    const matches = ids.filter((id) => id.includes(TOOL_ID));
    expect(matches).toEqual([TOOL_ID]);
    expect(ids.some((id) => id.endsWith(`_${TOOL_ID}`) && id !== TOOL_ID)).toBe(false);

    const log = existsSync(broken.opencodeLog)
      ? readFileSync(broken.opencodeLog, "utf8")
      : "";
    expect(log).toMatch(/level=WARN/);
    expect(log).toMatch(/stage=read/);
    expect(log).toContain(`error=${BOOM}`);
    expect(log).toContain(`target=${broken.pluginDir}`);
    expect(log).toContain(`entrypoint=file://${join(broken.pluginDir, "dist", "tui", "index.js")}`);

    // Every healthy plugin in the same TUI runtime still loaded and worked.
    const entries = tuiEntries(broken);
    expect(entries.some((entry) => entry.ev === "tui-probe-setup")).toBe(true);
    expect(
      entries.find((entry) => entry.ev === "server-info")?.["ok"],
    ).toMatchObject({ version: hostVersion });
    expect(
      entries.find((entry) => entry.ev === "handshake")?.["ok"],
    ).toMatchObject({ ok: true, plugin: PANEL_NAME });
    // The broken entry registered no command of its own.
    expect(entries.find((entry) => entry.ev === "commands")?.["ours"]).toEqual([]);

    // A live OpenCode session on the same host can rewrite this file on its
    // own; the fingerprint in the message makes that distinguishable from a
    // leak in these isolated runs.
    expect(
      md5Of(GLOBAL_CONFIG),
      `${GLOBAL_CONFIG} changed while this file ran (external writer?)`,
    ).toBe(globalConfigBefore);
  }, 60_000);
});
