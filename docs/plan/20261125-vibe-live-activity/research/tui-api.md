# W1 research: opencode v2.4.1 TUI plugin API (loading, session.panel, keymap/slash, JSX build, headless proof, failure isolation)

Task `w1-tui-api`, plan `20261125-vibe-live-activity`. Read-only research; the only repo
files written are under `docs/plan/20261125-vibe-live-activity/research/` (this file plus
`tui-api-probes.jsonl`, a copy of the raw probe log).

Evidence base:

- Binary: `/home/vlad/.opencode/bin/opencode`, `opencode --version` => `opencode v2.4.1`
  (275 MB single bun binary; `opencode2` is a sh wrapper).
- Typings: `opencode-plugin/node_modules/@opencode/plugin@2.4.1` (`dist/tui/*.d.ts`,
  `dist/host.d.ts`, `dist/promise/*`) and `@opencode/client@2.4.1` (`dist/promise/*`),
  `@opencode/schema@2.4.1` (`dist/rpc.d.ts`).
- Live probes: throwaway packages in `/tmp/opencode/tui/pkgs/*` (14 packages), config
  `/tmp/opencode/tui/cfg/opencode.json`, project cwd `/tmp/opencode/tui/proj`. Full env
  isolation on every invocation:
  `OPENCODE_CONFIG_DIR=/tmp/opencode/tui/cfg OPENCODE_DB=/tmp/opencode/tui/db/opencode.db
  XDG_DATA_HOME=/tmp/opencode/tui/data XDG_CACHE_HOME=/tmp/opencode/tui/cache
  XDG_STATE_HOME=/tmp/opencode/tui/state PROBE_LOG=/tmp/opencode/tui/logs/all.jsonl`.
  Probe plugins log JSONL via `node:fs` appendFileSync; never touch stdout.
- Runs: `opencode serve --port 4096 --hostname 127.0.0.1` (background, cwd = probe
  project), `opencode api --server http://127.0.0.1:4096 ...`, and headless TUI via pty:
  `timeout --signal=TERM 25..70 script -qec "opencode --server http://127.0.0.1:4096 [--session <id>]" ptyN.log`
  with `TERM=xterm-256color COLUMNS=120 LINES=40 OTUI_DUMP_CAPTURES=true`.
- User config untouched: md5 of `/home/vlad/.config/opencode/opencode.json` was
  `7a8b27348638b9421dbc9bb6e0f1707a` before and after all runs. Repo `git status` clean
  except the two `docs/plan/` dirs (HEAD dfd9316).
- No billable call: no `opencode run --prompt` anywhere; only `serve`, `api` (plugin /
  session create), and TUI runs. Sessions were created via `POST /api/session` or
  `client.session.create` (cost 0 observed).

Raw probe log: `research/tui-api-probes.jsonl` (430 lines; every line quoted below is in it).

## (a) Dual server+TUI package.json convention - VERDICT

The TUI entrypoint is resolved exactly like the server entrypoint, via subpath resolution -
NOT via a top-level `"tui"` path field:

- With `exports` present: `exports["./tui"]` must exist and point at the TUI entry
  (any path, any of .js/.ts/.tsx/.jsx). `exports["."]` (or `"server"`) is the server entry.
- Without `exports` (or without package.json name+exports): conventional root file names
  `server.{js,ts,...}` and `tui.{js,ts,tsx,jsx,...}`.
- The top-level `"tui"` field in package.json is NOT an entrypoint resolver in 2.4.1. It
  only feeds the reported feature flag. Binary evidence (grep -aoF context):
  `features:{...b?{server:!0}:{},...h.tui?{tui:!0}:{},...b&&h.rpc?{rpc:!0}:{},...h.gui?{gui:!0}:{}}`
  (h = raw package.json; compare gui, which does use its field as a file: `gui:h.gui?{file:h.gui,...}`).
  Resolver (binary byte offset 170682989, same as SDK `dist/host.js:6-42`):
  `return{server:t(["server",""]),tui:t(["tui"]),rpc:t(["rpc"]),gui:[...]}` where for a named
  package `t(["tui"])` = `Bun.resolveSync("<name>/tui", dir)` (exports subpath); for an unnamed
  local dir it is `path.resolve(dir, "tui")` (conventional root file). SDK manifest schema
  reads only `name` + `exports` (`dist/host.js:57`), confirming the field is ignored for
  resolution. Typings: `dist/host.d.ts:6-16` (`Entrypoints { server?, tui?, rpc?, gui? }`),
  `dist/host.d.ts:17` `resolve(input: Target)`.

Live matrix (config-declared absolute package dirs; "tui loaded" = `tui-module-loaded` JSONL
from the pty TUI run):

| package | package.json shape | server entry loaded | tui entry loaded |
|---|---|---|---|
| probe-dual | `exports {".":"./server.js","./tui":"./tui.js"}` + top-level `"tui":"./tui.js"` | yes | yes (via exports ./tui) |
| probe-exports | `exports {".":"./server.js","./tui":"./tui-exports.js"}` (no top-level field) | yes | yes |
| probe-conventional | no package.json; root `server.js` + `tui.js` | yes | yes |
| probe-tsx | `exports {".":"./server.js","./tui":"./tui.tsx"}` | yes | yes (.tsx source) |
| probe-sub / sub2 / c / d / e | `exports {".":"./server.js","./tui":"./dist/tui.js"}` (built JS in subdir) | yes | yes |
| probe-field | `exports {".":"./server.js"}` + `"tui":"./tui-field.js"` | yes | NO (field ignored) |
| probe-field2 | no exports, `"tui":"./custom-tui.js"` | yes (root server.js) | NO (field ignored; name not `tui.*`) |
| probe-throw-import / probe-throw-setup | `exports {".":"./server.js","./tui":"./<x>-tui.js"}` (tui throws) | yes | attempted, failed (see (h)) |

CORRECTION to plan.yaml w3 expectation (line ~412, `top-level "tui": "./dist/tui/index.js"`):
the dual package must use `"exports": { ".": "./dist/server/index.js", "./tui": "./dist/tui/index.js" }`.
A top-level `"tui"` string alone does not register a TUI entrypoint (proven by probe-field /
probe-field2). Keeping the top-level `"tui"` field additionally is harmless (feature flag only).

Caveat discovered live: two packages whose entries call `Plugin.define` with the SAME `id`
collide - the second target is skipped entirely (no server, no tui load, no error line).
probe-jsxbuilt2 was an accidental copy with a duplicated server id and never loaded; renamed
copies (probe-c/d/e) with identical content loaded fine. Plugin ids must be unique per package.

## (b) Host handling of `@opencode/plugin/tui`, `@opentui/solid`, JSX - VERDICT

Binary rewrite map (grep -aoF context, minified):
`DDt={"@opentui/solid":Tce,"@opentui/solid/components":Py,"@opentui/solid/jsx-runtime":Uy,"@opentui/solid/jsx-dev-runtime":ky,"solid-js":hle,"solid-js/store":kce}`
plus `YW({additional:{"@opencode/plugin/tui":{Plugin:zee,PluginContextProvider:hR,usePlugin:Yee}},preserve:eW})`.
So in TUI-loaded code, imports of `@opencode/plugin/tui` (and `.../index`, `.../plugin`,
`.../context`, `.../solid` variants) and of `@opentui/solid`, `@opentui/solid/jsx-runtime`,
`@opentui/solid/jsx-dev-runtime`, `solid-js`, `solid-js/store` are rewritten to bundled
chunks - the plugin package does NOT need to install these peers for the TUI runtime.
Additionally a bun plugin transpiles `.tsx/.jsx` (and `.ts/.js` outside node_modules) with a
Solid JSX transform (`moduleName: "@opentui/solid"`, `generate: "universal"`), so source
`.tsx` entries work uncompiled.

Live results:

- Source `.tsx` entry (`probe-tsx`, `exports["./tui"]:"./tui.tsx"` with `<text>...</text>` in
  slot renders): loaded, setup ran, `slot-render-app` fired, and the rendered string
  `probe-tsx-app` appears in the pty capture (`pty2.log`/`pty3.log` grep count 1).
- tsc-built entry: built `probe-c`/`probe-sub2` with repo typescript
  (`"jsx":"react-jsx","jsxImportSource":"@opentui/solid"`, outDir dist) emitting
  `import { jsx as _jsx } from "@opentui/solid/jsx-runtime"`. Verdict: LOADS AND RENDERS.
  `probe-sub2`: `tui-module-loaded` with `jsxType:"function"`, `slot-render-app`, and
  `probe-sub2-app-el` found in `pty4.log`; `slot-render-panel` fired with the open panel.
  So a tsc-built plugin (`jsx: react-jsx`, `jsxImportSource: @opentui/solid`) is viable; no
  need for the source-.tsx fallback. The fallback (source .tsx entry) is also proven.
- `import * as Solid from "@opentui/solid"` in TUI code works: `solidKeys` included
  `Dynamic`, `createElement`, `baseComponents`, `Slot`, renderable classes, etc.
- `import { jsx } from "@opentui/solid/jsx-runtime"` resolves (functions present), but
  CALLING `jsx(...)` at module scope throws `No renderer found` (opencode.log:
  `stage=read error="No renderer found" target=.../probe-jsxrt entrypoint=.../tui.js`).
  Create elements only inside `render`/setup-with-renderer, never at module top level.

## (c) session.panel slot semantics

Typings (`dist/tui/context.d.ts`): `SlotMap["session.panel"]: PanelInput` (line 175),
`PanelInput` lines 143-153: `{ name, sessionID, width, presentation, focused, focus(), close(), toggleFullscreen() }`,
`PanelPresentation = "panel" | "fullscreen"` (line 141), `SlotClaim` placements
prepend/append/before/after/replace lines 203-235 ("at the same target the last-enabled claim
wins; an ancestor replacement beats a descendant"), `ui.slot(claim)` line 481,
`ui.panel` lines 432-444: `open(name, {presentation?}): boolean`, `close()`, `current(): {name, sessionID} | undefined`.

Host implementation (binary, grep -aoF `panel.open` context):
`open(p,m){if(!r.panel||!t.registry.active())return!1; let y=r.route.data; if(y.type!=="session")return!1; return r.panel.open({plugin:t.id,name:p,sessionID:y.sessionID},m?.presentation),!0}`;
`close:()=>r.panel?.release(t.id)`; `current()` returns the panel only if `p.plugin===t.id`.
So: open() returns false unless the plugin registry is active (i.e. NOT during setup - see
live below) AND the current route is a session route; close() releases only this plugin's
panel; current() is per-plugin.

Live (pty run with `--session ses_...`, deferred calls 6 s after setup returned):

```
{"ev":"panel.open-at-home","ok":false}                       <- called inside setup: registry not active yet => false
{"ev":"route-after-navigate","route":{"type":"session","sessionID":"ses_..."}}
{"ev":"slot-render-panel","name":"probe-panel","sessionID":"ses_...","width":80,"presentation":"fullscreen","focused":false}
{"ev":"panel.open","ok":true,"current":{"name":"probe-panel","sessionID":"ses_..."}}
{"ev":"slot-render-panel",...,"focused":true}                 <- after panelInput.focus()
{"ev":"panel-input","name":"probe-panel","width":80,"presentation":"fullscreen","focused":true}
{"ev":"panel-after-focus","focused":true}
{"ev":"panel-after-toggle","presentation":"fullscreen",...}  <- toggleFullscreen() called
{"ev":"panel.open2","ok":true,"current":{"name":"probe-panel-2",...}}  <- second open replaces this plugin's current panel
{"ev":"panel.after-close"}                                    <- current() === undefined after ui.panel.close()
```

Multiple claimants: probe-dual, probe-tsx, probe-sub2/c/d/e all claimed `append:"session.panel"`
and ALL renders fired with the same input (`name`, `width:80` at COLUMNS=120). The builtin
`opencode.diffs` claims the same slot and gates with `when: n.name==="diff"` (binary) - each
claim decides from `input.name`. `width` is the host-allocated panel width (80 at 120 cols).
`focus()` sets `focused:true` (observed re-render). In the headless 120-col run the host
presented `"fullscreen"` even when `"panel"` was requested (observed in slot input); treat
`presentation` as a hint - the host owns the final presentation. `close()` only hides the
panel; it never cancels anything (matches plan risk decision "panel close never cancels").

## (d) keymap.layer commands, slash listing, bind format, ctrl+shift+v conflicts

Typings (`dist/tui/context.d.ts`): `KeymapCommand` lines 343-369 (`id?` 345, `bind?: false|string` 355,
`palette?: true` 357, `slash?: {name, aliases?, arguments?}` 359-364, `run(input?, event?)` 368 -
"return false to continue"); `KeymapLayer` lines 370-383 (`mode?` 372 defaults to base, `enabled?` 374,
`target?: () => Renderable|null` 376, `priority?` 378 "resolves conflicts with other active
layers", `commands?` 380, `bindings?` 382); `Keymap` lines 395-420: `layer(factory)` 402
("factory must be pure... initial command-shape errors throw synchronously; OpenTUI handles
binding-parse errors"), `dispatch(id, input?)` 404, `shortcuts(id)` 406, `commands()` 408,
`pending()` 410, `active()` 412, `mode.current()/push()` 414-419.

Headless assertion points (proven live in setup): `keymap.commands()` lists every reachable
command including plugin ones with their `slash`/`bind`/`palette` fields - this is where the
slash name is asserted headlessly. `keymap.active()` (empty pending) lists reachable bindings
`{key,title}` and RESOLVES conflicts. `keymap.shortcuts(id)` returns the formatted bind list.

Live:

```
{"ev":"keymap","total":96,"probe":[
  {"id":"probe.top","bind":"ctrl+shift+v"},
  {"id":"probe.high","bind":"alt+v"},
  {"id":"probe.open","bind":"ctrl+shift+v","slash":{"name":"vibe-activity","aliases":["va"],"arguments":true},"palette":true},
  {"id":"probe.alt","bind":"ctrl+shift+v"},
  {"id":"probe.low","bind":"alt+v"}]}
{"ev":"shortcuts","open":["ctrl+shift+v"],"low":["alt+v"],"high":["alt+v"]}
{"ev":"keymap-pending","pending":[],"activeCount":29,
 "activeProbe":[{"key":"ctrl+shift+v","title":"Probe top priority"},{"key":"alt+v","title":"Probe high alt+v"}]}
```

Conflict behavior (three commands bound `ctrl+shift+v`, two bound `alt+v`, one layer with
`priority:10`): registration does NOT throw and `shortcuts()` returns the bind for every
command; `active()` shows only the priority-10 layer's command per bind. A real keypress
piped into the pty (`printf '\033v'` = alt+v) dispatched to `probe.high` (priority 10), not
`probe.low`: `{"ev":"cmd-run","cmd":"probe.high"}`. So: higher `priority` layer wins a shared
bind at dispatch; the shadowed commands remain reachable via slash/palette/`dispatch(id)`.

Bind string format (typings + builtins in binary): `+`-joined modifiers+key
(`ctrl+shift+v`, `shift+tab`, `alt+v`), comma = key sequence (`"escape,ctrl+c"` seen in the
builtin diff menu layer). `ctrl+shift+v` has 0 matches in the 2.4.1 binary (checked
`strings -a ... | grep -c -F`), i.e. it is FREE in 2.4.1 - no builtin conflict. Conflict-check
method for w7: register the command with `bind:"ctrl+shift+v"` plus a second probe command
with the same bind in a `priority:10` layer, then assert via `keymap.active()` that only the
expected title owns the key, and pipe `\x16`-style keys through a pty only if a real dispatch
proof is needed (legacy terminals cannot distinguish ctrl+shift+v from ctrl+v, so prefer the
`active()` assertion). Fallback design (already exercised): the same command also registers
`slash:{name:"vibe-activity",aliases:["va"],arguments:true}` + `palette:true`, and
`keymap.dispatch("probe.open","hello-args")` delivered `input` to `run`
(`{"ev":"cmd-run","cmd":"probe.open","input":"hello-args"}`), so the command is reachable
without the bind. Layer scoping for panel keys: `mode` (e.g. builtin uses `mode:"global"` for
`diff.open`, `mode:"menu"` for the diff file menu) and `target: () => Renderable` (seen in the
builtin dialog layer with `priority:1, target:d`) - use `target` to scope scroll keys to the
focused panel renderable.

Builtin reference (binary): plugin id `opencode.diffs` claims `append:"session.panel"`,
registers router page `name:"diff"`, and registers layer `mode:"global"` command
`{id:"diff.open", slash:{name:"diff"}, palette:true, run(){...ui.panel.open("diff",{presentation})...
router.navigate({type:"plugin",name:"diff",data:{sessionID,returnRoute}})}}` - the exact
pattern to copy for `vibe-activity`.

## (e) storage.memory vs storage.store

Typings `dist/tui/context.d.ts:6-22`: `store(key,{initial})` -> `[Store, async mutator]` -
"durable JSON state: persisted to disk, survives hot reloads and TUI restarts, live-synced
across TUI instances" (lines 8-13). `memory(key,{initial})` -> `[Store, sync mutator]` -
"ephemeral in-memory... survives plugin hot reloads... gone when the TUI exits; updates are
synchronous" (lines 15-21).

Live: `memory` mutator applied synchronously (`{"ev":"storage-memory","n":7}` immediately);
`store` mutator is awaited (`{"ev":"storage-store","n":9}`) and persisted to
`/tmp/opencode/tui/state/opencode/latest/tui/plugin.<plugin-id>.<key>.json`
(observed file `plugin.probe-dual-tui.probe-store.json` containing `{"n":9}`). No such file
for the memory key. Verdict: `store` for durable per-plugin settings, `memory` for ephemeral
session-scoped state.

## (f) Non-billable TUI-load verification recipe (for w7)

All under the isolated env (`OPENCODE_CONFIG_DIR`/`OPENCODE_DB` file path/XDG_*; verified via
`opencode debug paths`). Timeouts observed: serve ready <= ~6 s; TUI probe run bounded by
`timeout 25..70 s`.

1. `opencode --version` => `opencode v2.4.1`.
2. Start server: `opencode serve --port 4096 --hostname 127.0.0.1 &` (cwd = probe project).
   Readiness: poll `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:4096/api/plugin`
   until non-000 (direct curl gets 401 - auth required - that is fine; use `opencode api`).
3. `opencode api --server http://127.0.0.1:4096 get /api/plugin` - NOTE: returns
   `{"location":...,"data":[]}` for config-declared plugins in 2.4.1 (confirmed), so this
   endpoint CANNOT prove loading; use probe logs instead.
4. Server-side proof: probe server entry appends `{"runtime":"server","ev":"server-setup"}`
   and `ctx.tool.list()` ids including its own registered tool. Optionally
   `ctx.rpc.register(def, handlers)` (works; see below).
5. Create a session non-billable:
   `opencode api --server http://127.0.0.1:4096 post /api/session -d '{"title":"t","location":{"directory":"<proj>"}}'`
   => `{"data":{"id":"ses_...","cost":0,...}}`.
6. TUI load proof (pty): `cd <proj> && timeout --signal=TERM 45 script -qec "opencode --server http://127.0.0.1:4096 --session <sid>" pty.log`
   with `TERM=xterm-256color COLUMNS=120 LINES=40 OTUI_DUMP_CAPTURES=true`.
   `OTUI_DUMP_CAPTURES` is a real boolean env flag in the binary:
   `Bp({name:"OTUI_DUMP_CAPTURES",description:"Dump captured stdout and console caches when the renderer exit handler runs.",type:"boolean",default:!1})`.
   Assertions on the probe JSONL after the run (all observed):
   - `grep '"ev":"tui-module-loaded"'` per plugin id (entry loaded),
   - `grep '"ev":"tui-setup"'` (Plugin.define setup ran),
   - `grep '"ev":"slot-render-app"'` / `"slot-render-panel"` (slot claims render),
   - `grep` the pty log for a marker string the slot renders (e.g. `probe-tsx-app`,
     `probe-sub2-app-el` were found in pty2/pty4 captures),
   - `grep '"ev":"client-rpc-ping"'` => `{"result":{"pong":42,"via":"server:2.4.1"}}`,
   - `grep '"ev":"client-server-info"'` => `{"version":"2.4.1"}`.
7. Server-RPC handshake from TUI setup against `opencode serve` (proven): in the TUI entry,
   `await ctx.client.server.info()` and `await ctx.client.rpc(def).ping({n:41})` where `def`
   is a shared plain-object `Rpc.PortableDefinition` (`{id:"probe.rpc.dual", methods:{ping:{input:<jsonschema>, output:<jsonschema>}}, events:{...}}`;
   types `@opencode/schema/dist/rpc.d.ts` `PortableDefinition`; client side
   `OpenCodeClient.rpc` at `@opencode/client/dist/promise/client.d.ts:367`,
   `RpcApi` at `dist/promise/rpc.d.ts`). Server side registers with
   `ctx.rpc.register(def, handlers)` returning `RpcRegistration` with `events.emit(...)`
   (`@opencode/plugin/dist/promise/rpc.d.ts` lines 1-27; `RpcDomain` on the server context
   at `dist/promise/plugin.d.ts:52`). Live: server logged `{"ev":"rpc-registered","port":"probe.rpc.dual"}`
   and the TUI got `pong:42` from the `serve` process. `ctx.data.on("rpc.<id>.<name>", ...)`
   is typed via the `rpc.${string}` event member (`context.d.ts:34`, client
   `promise/client.d.ts:371` event union includes `` `rpc.${string}` ``); the tick event was
   emitted server-side before the TUI subscribed so delivery was not observed - assert via
   the method call, or re-emit after subscription (gap, see below).
8. Cleanup: `kill <serve pid>`; TUI runs self-terminate via `timeout`. Assert no orphan
   processes (`pgrep -f 'opencode serve'`).

## (g) ui.router.current() shape

Typings `context.d.ts:116-129`: `Route = {type:"home"} | {type:"session",sessionID} | {type:"plugin",id,name,data?}`;
`router` at 427-431: `register(page): ()=>void`, `navigate(destination)`, `current(): Route`.
Live: at TUI start without session: `{"type":"home"}`; with `--session <sid>` or after
`router.navigate({type:"session",sessionID})`: `{"type":"session","sessionID":"ses_..."}`.
Binary: `navigate` maps `{type:"plugin"}` to the host route with `id` defaulting to the
plugin's own id; `current()` returns the host route data. Builtin diff navigates
`{type:"plugin", name:"diff", data:{sessionID, returnRoute}}`.

## (h) CRITIC failure-isolation probe (throwing tui entry) - RESULT

Packages `probe-throw-import` (tui entry throws at module top level) and
`probe-throw-setup` (module loads, `setup` throws), each with a healthy server entry
(`exports {".":"./server.js","./tui":...}`), both config-declared alongside 12 other probes.

- Server runtime: both server entries loaded and registered their tools:
  `{"runtime":"server","id":"probe-throw-import","ev":"server-setup",...,"toolCount":34}` /
  `{"ev":"server-tools-after","hasOwnTool":true}` (same for throw-setup), and all
  `opencode api` calls (session create etc.) kept working. A throwing TUI entry does NOT
  affect the server entry - they load in separate runtimes.
- TUI runtime: opencode.log records the failures and reconciliation completes with the
  other plugins loaded:
  `level=WARN msg="plugin operation failed" component=plugin stage=read error=probe-tui-boom-import target=/tmp/opencode/tui/pkgs/probe-throw-import entrypoint=file:///.../probe-throw-import-tui.js`
  and `stage=setup error=probe-tui-boom-setup plugin=probe-throw-setup-tui target=.../probe-throw-setup`,
  then `msg="plugin reconciliation completed" plugins=21 role=cli`. In the same runs all
  healthy probes logged `tui-setup-done`, panels opened, RPC ping answered - the TUI process
  stayed alive and functional. So a broken TUI entry is isolated per-plugin (failed state),
  it neither crashes the TUI nor touches the server.
- w7 test shape: config-declare the throwing dual package + one healthy probe; assert
  (server) `server-setup` + `hasOwnTool:true` in the jsonl and `opencode api ... post /api/session`
  200; (tui) pty run asserts healthy probe's `tui-setup-done` AND opencode.log WARN lines
  `stage=read error=...` / `stage=setup error=...` for the throwing package.

## Gaps / not present in 2.4.1

- `ctrl+shift+v` has zero binary matches - free in 2.4.1; no builtin conflict to design around
  (re-check on upgrade).
- `/api/plugin` returns `data:[]` for config-declared plugins (location-scoped reporting);
  headless proof must come from probe logs, not this endpoint.
- `plugin.updated` events were NOT observed firing for initial load failures (subscription in
  setup raced the load); failure evidence comes from opencode.log WARN lines instead.
- `tui.command.execute` did NOT fire on programmatic `keymap.dispatch` (only `run` executed);
  it presumably fires on real prompt slash execution - unverified headlessly.
- The `rpc.<id>.<event>` subscription type exists but event delivery was not observed (emit
  raced subscription); method calls over `client.rpc` ARE proven.
- In the headless 120-col pty the panel rendered `presentation:"fullscreen"` even when
  `"panel"` was requested; `width` was 80. Treat presentation as host-decided.
- DoD(16) privacy scope is GLOBAL per orchestrator adjudication: no `agent_thought_chunk`
  text may be displayed anywhere, including the existing `progress.ts` path (separate task
  strips it); the TUI panel must render only non-thought fields.
