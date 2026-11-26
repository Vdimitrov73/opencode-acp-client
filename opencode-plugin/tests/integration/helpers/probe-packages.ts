/**
 * Throwaway plugin packages for the w7 integration tests.
 *
 * The repo plugin lives on /mnt/c, where the host's per-import file watcher
 * setup costs seconds per file; a real TUI/plugin boot from there does not
 * finish inside any bounded test. Every package below is therefore materialised
 * under /tmp/opencode, with the package's own `exports` shape unchanged (the
 * dual `"."` + "./tui" layout proven by research/tui-api.md (a)).
 *
 * Two probes are used:
 * - `w7-driver` (server): imports the plugin's compiled shared contract,
 *   activity store, publisher and sanitizer, registers the real
 *   `VIBE_ACTIVITY_RPC` definition and a test-only `w7.control` definition that
 *   can seed/append/publish/seal. The plugin's private singleton store cannot be
 *   seeded without a billable model prompt, so this is the non-billable way to
 *   drive the real contract over the real HTTP/SSE transport. It is the pattern
 *   of research/rpc.md's server probe.
 * - `w7-cmdprobe` (server + tui): logs `ctx.tool.list()` server-side and, in
 *   the TUI runtime, `client.server.info()`, the shared-definition handshake,
 *   `keymap.commands()`, `ui.panel.open`, `ui.router.current()` and
 *   `ctx.data.on("rpc.<id>.activity")` delivery. It is a separate package so the
 *   real plugin's registrations can be observed from the host API.
 *
 * Generated files are throwaway test fixtures: no ANSI, no network, no model.
 */

import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  PLUGIN_DIR,
  REPO_ROOT,
  type Workspace,
} from "./live-harness.js";

export interface PackagePaths {
  /** Copy of the repo plugin package (server + tui entries). */
  readonly plugin: string;
  readonly driver: string;
  readonly cmdprobe: string;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Materialises the plugin package and its `opencode-acp-client/vibe` runtime
 * dependency entirely under /tmp. `brokenTui` replaces the TUI entry with a
 * module that throws at import (critic isolation probe, research/tui-api.md
 * (h)); the server entry stays the real build.
 */
export function copyPluginPackage(
  workspace: Workspace,
  options: { readonly brokenTui?: boolean; readonly boomMessage?: string } = {},
): PackagePaths {
  const packagesRoot = join(workspace.root, "packages");
  const plugin = join(packagesRoot, "plugin");
  mkdirSync(join(plugin, "node_modules"), { recursive: true });

  cpSync(join(PLUGIN_DIR, "package.json"), join(plugin, "package.json"));
  cpSync(join(PLUGIN_DIR, "dist"), join(plugin, "dist"), { recursive: true });

  // The host rewrites `@opencode/plugin` at runtime; the link keeps the type
  // imports resolvable for any tooling that follows them.
  symlinkSync(
    join(PLUGIN_DIR, "node_modules", "@opencode"),
    join(plugin, "node_modules", "@opencode"),
    "dir",
  );
  symlinkSync(
    REPO_ROOT,
    join(plugin, "node_modules", "opencode-acp-client"),
    "dir",
  );

  if (options.brokenTui === true) {
    writeFileSync(
      join(plugin, "dist", "tui", "index.js"),
      `throw new Error(${JSON.stringify(options.boomMessage ?? "w7-tui-boom-import")});\n`,
    );
  }

  const driver = join(packagesRoot, "driver");
  writeDriverPackage(workspace, driver);
  const cmdprobe = join(packagesRoot, "cmdprobe");
  writeCmdprobePackage(workspace, cmdprobe, plugin);

  return { plugin, driver, cmdprobe };
}

/** The test-only server probe: real contract, real store/publisher/sanitizer. */
function writeDriverPackage(workspace: Workspace, dir: string): void {
  mkdirSync(dir, { recursive: true });
  // The driver imports the repo build directly: its facade dependency
  // (`opencode-acp-client/vibe` -> effect/zod) resolves through the repo's own
  // node_modules, and the few imported files are cheap enough to watch.
  const pluginDist = join(PLUGIN_DIR, "dist");
  const url = (file: string): string => JSON.stringify(pathToFileURL(file).href);
  const rpcUrl = url(join(pluginDist, "rpc.js"));
  const storeUrl = url(join(pluginDist, "activity", "store.js"));
  const publisherUrl = url(join(pluginDist, "activity", "publisher.js"));
  const logUrl = JSON.stringify(join(workspace.root, "driver.jsonl"));

  writeJson(join(dir, "package.json"), {
    name: "w7-driver",
    version: "0.0.0",
    type: "module",
    exports: { ".": "./server.js" },
  });

  const source = `import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin";
import { VIBE_ACTIVITY_RPC } from ${rpcUrl};
import { ActivityStore } from ${storeUrl};
import { ActivityPublisher } from ${publisherUrl};

const LOG = process.env.W7_LOG ?? ${logUrl};
const log = (event, extra = {}) => {
  try {
    appendFileSync(LOG, JSON.stringify({ ev: event, ...extra }) + "\\n");
  } catch {}
};

const ANY_OBJECT = { type: "object" };
const OBJECT_INPUT = { type: "object" };
const INSTANCE = {
  type: "object",
  properties: {
    invocationId: { type: "string" },
    opencodeSessionID: { type: "string" },
  },
  required: ["invocationId", "opencodeSessionID"],
  additionalProperties: false,
};
const APPEND_INPUT = {
  type: "object",
  properties: {
    invocationId: { type: "string" },
    event: { type: "object" },
  },
  required: ["invocationId", "event"],
  additionalProperties: false,
};
const CONTROL = {
  id: "w7.control",
  methods: {
    begin: { input: INSTANCE, output: ANY_OBJECT },
    append: { input: APPEND_INPUT, output: ANY_OBJECT },
    burst: { input: OBJECT_INPUT, output: ANY_OBJECT },
    publishStored: { input: OBJECT_INPUT, output: ANY_OBJECT },
    seal: {
      input: { type: "object", required: [], additionalProperties: false },
      output: ANY_OBJECT,
    },
    afterClose: { input: OBJECT_INPUT, output: ANY_OBJECT },
  },
  events: {},
};

export default Plugin.define({
  id: "w7-driver",
  async setup(ctx) {
    const store = new ActivityStore();
    let registration = null;
    let closed = false;
    const publisher = new ActivityPublisher({
      emit: (event) => {
        if (closed || registration === null) return;
        return registration.events.emit("activity", event);
      },
    });

    const close = async () => {
      if (closed) return;
      closed = true;
      publisher.dispose();
      store.dispose();
      await registration.dispose();
    };

    // Same five read handlers as the plugin's server entry, over the same store.
    registration = await ctx.rpc.register(VIBE_ACTIVITY_RPC, {
      async listInvocations() {
        return { invocations: [...store.listInvocations()] };
      },
      async getSnapshot(input) {
        const snapshot = store.snapshot(input.invocationId);
        return snapshot === null
          ? {
              invocation: {
                invocationId: input.invocationId,
                opencodeSessionID: "unknown",
                status: "exited",
                startedAt: 0,
                lastSeq: 0,
                closed: true,
              },
              events: [],
            }
          : { invocation: snapshot.invocation, events: [...snapshot.events] };
      },
      async getEventsAfter(input) {
        return { events: [...store.eventsAfter(input.invocationId, input.afterSeq)] };
      },
      async getLatestState() {
        return { invocations: [...store.latestState()] };
      },
      async handshake() {
        return { ok: true, plugin: VIBE_ACTIVITY_RPC.id, version: "0.1.0" };
      },
    });

    await ctx.rpc.register(CONTROL, {
      async begin(input) {
        return store.begin({
          invocationId: input.invocationId,
          opencodeSessionID: input.opencodeSessionID,
        });
      },
      async append(input) {
        const wire = store.append(input.invocationId, {
          invocationId: input.invocationId,
          at: Date.now(),
          ...input.event,
        });
        if (wire !== null) publisher.publish(wire);
        return { appended: wire !== null, seq: wire === null ? null : wire.seq };
      },
      async burst(input) {
        const count = Number(input.count ?? 0);
        for (let index = 0; index < count; index += 1) {
          const wire = store.append(input.invocationId, {
            type: "warning",
            invocationId: input.invocationId,
            message: "burst " + index,
            at: Date.now(),
          });
          if (wire !== null) publisher.publish(wire);
        }
        return { count };
      },
      async publishStored(input) {
        const snapshot = store.snapshot(input.invocationId);
        const events = snapshot === null ? [] : snapshot.events;
        for (const event of events) publisher.publish(event);
        return { count: events.length };
      },
      async seal() {
        await close();
        return { closed };
      },
      async afterClose(input) {
        const wire = store.append(input.invocationId, {
          type: "warning",
          invocationId: input.invocationId,
          message: "late",
          at: Date.now(),
        });
        if (wire !== null) publisher.publish(wire);
        return { appended: wire !== null };
      },
    });

    log("driver-setup");
  },
});
`;

  writeFileSync(join(dir, "server.js"), source);
}

/** Server + TUI observation probe (tool ids, keymap, panel, data.on). */
function writeCmdprobePackage(
  workspace: Workspace,
  dir: string,
  pluginDir: string,
): void {
  mkdirSync(dir, { recursive: true });
  const rpcUrl = JSON.stringify(pathToFileURL(join(pluginDir, "dist", "rpc.js")).href);
  const tuiLog = JSON.stringify(join(workspace.root, "tui-probe.jsonl"));

  writeJson(join(dir, "package.json"), {
    name: "w7-cmdprobe",
    version: "0.0.0",
    type: "module",
    exports: { ".": "./server.js", "./tui": "./tui.js" },
  });

  writeFileSync(
    join(dir, "server.js"),
    `import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin";

const LOG = process.env.W7_LOG;
const snapshot = async (ctx) => {
  try {
    const ids = (await ctx.tool.list()).map((tool) => tool.id);
    appendFileSync(LOG, JSON.stringify({ ev: "tools", ids }) + "\\n");
  } catch {
    // The host may be shutting down; the last snapshot is the evidence.
  }
};

export default Plugin.define({
  id: "w7-cmdprobe-server",
  async setup(ctx) {
    // Later than the plugin's own setup so the tool list is complete.
    for (const delay of [1_500, 5_000, 15_000, 30_000]) {
      setTimeout(() => {
        void snapshot(ctx);
      }, delay).unref();
    }
  },
});
`,
  );

  writeFileSync(
    join(dir, "tui.js"),
    `import { appendFileSync } from "node:fs";
import { Plugin } from "@opencode/plugin/tui";
import { VIBE_ACTIVITY_RPC } from ${rpcUrl};

const LOG = process.env.W7_TUI_LOG ?? ${tuiLog};
const PANEL = "opencode-acp-client.vibe-activity";
const EVENT_TYPE = "rpc." + PANEL + ".activity";
const log = (event, extra = {}) => {
  try {
    appendFileSync(LOG, JSON.stringify({ ev: event, ...extra }) + "\\n");
  } catch {}
};
const sleep = (ms) => new Promise((resume) => setTimeout(resume, ms));
const race = (promise, ms, label) =>
  Promise.race([
    promise.then((value) => ({ ok: value })).catch((error) => ({
      err: String((error && (error.type || error.message)) || error),
    })),
    sleep(ms).then(() => ({ timeout: label })),
  ]);

const ANY_OBJECT = { type: "object" };
const INSTANCE = {
  type: "object",
  properties: {
    invocationId: { type: "string" },
    opencodeSessionID: { type: "string" },
  },
  required: ["invocationId", "opencodeSessionID"],
  additionalProperties: false,
};
const APPEND_INPUT = {
  type: "object",
  properties: {
    invocationId: { type: "string" },
    event: { type: "object" },
  },
  required: ["invocationId", "event"],
  additionalProperties: false,
};
const CONTROL = {
  id: "w7.control",
  methods: {
    begin: { input: INSTANCE, output: ANY_OBJECT },
    append: { input: APPEND_INPUT, output: ANY_OBJECT },
  },
  events: {},
};

export default Plugin.define({
  id: "w7-cmdprobe-tui",
  setup(ctx) {
    log("tui-probe-setup");
    void (async () => {
      await sleep(2_500);
      log("server-info", await race(ctx.client.server.info(), 5_000, "server-info"));
      const location =
        ctx.location === undefined ? {} : { location: { directory: ctx.location.directory } };
      const rpc = ctx.client.rpc(VIBE_ACTIVITY_RPC);
      log("handshake", await race(rpc.handshake({}, location), 5_000, "handshake"));
      try {
        const commands = ctx.keymap.commands();
        log("commands", {
          count: commands.length,
          ours: commands
            .filter((command) =>
              String(command.id || "").startsWith("opencode-acp-client.vibe-activity"),
            )
            .map((command) => ({
              id: command.id,
              title: command.title,
              slash: command.slash && command.slash.name,
              bind: command.bind === false ? false : command.bind ?? null,
            })),
        });
      } catch (error) {
        log("commands-error", { message: String(error) });
      }
      try {
        log("route", ctx.ui.router.current());
      } catch {}
      try {
        const opened = ctx.ui.panel.open(PANEL);
        log("panel-open", { opened, current: ctx.ui.panel.current() });
      } catch (error) {
        log("panel-open-error", { message: String(error) });
      }
      const received = [];
      try {
        ctx.data.on(EVENT_TYPE, (event) => received.push(event.type));
        log("data-on-ok");
      } catch (error) {
        log("data-on-error", { message: String(error) });
      }
      await sleep(1_500);
      const control = ctx.client.rpc(CONTROL);
      log(
        "begin",
        await race(
          control.begin(
            {
              invocationId: "w7-inv",
              opencodeSessionID: ctx.location ? ctx.location.directory : "w7-session",
            },
            location,
          ),
          5_000,
          "begin",
        ),
      );
      log(
        "append",
        await race(
          control.append(
            { invocationId: "w7-inv", event: { type: "invocation_started" } },
            location,
          ),
          5_000,
          "append",
        ),
      );
      log(
        "append-tool",
        await race(
          control.append(
            {
              invocationId: "w7-inv",
              event: {
                type: "tool_started",
                toolCallId: "tc-1",
                title: "Ran a probe",
                kind: "execute",
                status: "in_progress",
              },
            },
            location,
          ),
          5_000,
          "append-tool",
        ),
      );
      await sleep(2_500);
      log("data-on-seen", { types: received });
      try {
        log("panel-state", { current: ctx.ui.panel.current() });
      } catch {}
    })().catch((error) => {
      log("async-error", { message: String((error && error.stack) || error) });
    });
  },
});
`,
  );
}

/** Writes the project-local config that the host reads for this location. */
export function writeProjectConfig(
  workspace: Workspace,
  entries: ReadonlyArray<{
    readonly package: string;
    readonly options?: Readonly<Record<string, unknown>>;
  }>,
): void {
  writeJson(join(workspace.project, "opencode.json"), {
    plugins: entries.map((entry) =>
      entry.options === undefined
        ? { package: entry.package }
        : { package: entry.package, options: entry.options },
    ),
  });
}
