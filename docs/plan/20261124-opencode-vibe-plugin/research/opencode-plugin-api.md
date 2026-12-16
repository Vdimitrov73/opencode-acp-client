# W1 research: installed OpenCode plugin API (opencode v2.4.1)

Task `w1-opencode-api`, plan `20261124-opencode-vibe-plugin`. Read-only research.
All throwaway tests ran under `/tmp/opencode` with config/db/data fully isolated via
`OPENCODE_CONFIG_DIR=/tmp/opencode/cfg`, `OPENCODE_DB=/tmp/opencode/opencode.db`,
`XDG_DATA_HOME=/tmp/opencode/data`, `XDG_CACHE_HOME=/tmp/opencode/cache`,
`XDG_STATE_HOME=/tmp/opencode/state`. The user config
`/home/user/.config/opencode/opencode.json` was not modified (mtime still 2026-11-10,
md5 1c527676f225ce457c3b101a764d4b49 before and after). No model prompt was ever
sent (no `opencode run` with a prompt; only server/plugin/config/session-create/
permission-evaluate API calls).

Evidence base:

- Binary: `/home/user/.opencode/bin/opencode`, `opencode --version` => `opencode v2.4.1`
  (275 MB single bun binary; `opencode2` is a sh wrapper exec'ing it).
- SDK tarballs (downloaded with `npm pack` into /tmp, extracted):
  - `/tmp/opencode/sdk/package` = `@opencode/plugin@2.4.1`
    (npm: published 2026-11-23T15:45:59.255Z, `dist-tags.latest = 2.4.1`,
    `time.modified = 2026-11-24T19:14:54Z` - same release train as the binary).
    Main export: `.` -> `dist/promise/index.d.ts` (promise API). Subpaths `/effect`,
    `/host`, `/runtime`, `/tui`, `/gui*`, `./*` -> `dist/*.d.ts`.
  - `/tmp/opencode/schema/package` = `@opencode/schema@2.4.1` (Tool/Permission/
    Location/Session/Config namespaces the SDK re-exports).
  - `/tmp/opencode/client/package` = `@opencode/client@2.4.1`.
- Live server: `opencode serve` / background service under the isolated env; HTTP
  OpenAPI spec dumped via `opencode api get /openapi.json` to `/tmp/opencode/openapi-full.json`.
- Probe plugins (throwaway, in /tmp only):
  - `/tmp/opencode/proj/.opencode/plugins/probe` (package.json name+exports, index.js)
  - `/tmp/opencode/proj2/.opencode/plugins/probe2` (+ plugin-local
    `node_modules/@opencode/plugin` symlinked to the 2.4.1 tarball)
  - `/tmp/opencode/proj3/.opencode/plugins/probe3` (no package.json, root index.js only)
  Logs: `/tmp/opencode/probe-log.jsonl`, `probe2-log.jsonl`, `probe3-log.jsonl`.
- Docs (opencode.ai, 2026): /docs/plugins/, /docs/build/plugins/, /docs/build/plugins/server/,
  /docs/tools/, /docs/permissions/.

## (a) V1 vs V2 verdict: V2, proven from the installed binary

Verdict: the installed binary implements the **V2** plugin API only.

Binary string counts (`strings -a /home/user/.opencode/bin/opencode | grep -c -F`):

| marker | count | meaning |
|---|---|---|
| `@opencode/plugin` | 64 | V2 SDK specifier |
| `@opencode/plugin/tui` | 7 | V2 subpath exports |
| `@opencode/plugin/storage` | 2 | V2 subpath exports |
| `.opencode/plugins` | 1 | local autoload dir |
| `permission.assert` | 4 | V2 permission domain |
| `codemode` | 59 | V2 tool option |
| `Tool.Error` | 5 | V2 tool error class |
| `allow_once` / `allow_always` / `reject_always` | 3 / 3 / 2 | V2 permission option kinds |
| `session/load` | 3 | V2 API route |
| `@opencode-ai/plugin` | **0** | V1 SDK specifier absent |
| `tool.execute.after` | **0** | V1 hook name absent |
| `experimental_workspace` | **0** | V1 experimental key absent |

The `@opencode-ai/plugin@1.19.0` copy in `~/.config/opencode/node_modules` is a V1
leftover on disk, not evidence of V1 support in the binary. The matching SDK for this
binary is `@opencode/plugin@2.4.1` (published 2026-11-23T15:45Z, one day before the
binary's v2.4.1 release; `latest` tag = 2.4.1).

## (b) How local plugins load in v2.4.1 (all demonstrated live in /tmp/opencode)

Config key is `plugins` (plural), value `(string | { package: string, options?: Record<string, unknown> })[]`
(`@opencode/schema@2.4.1` `dist/config/plugin.d.ts`: `Entry = { package: String, options?: Record<String,Unknown> }`,
`Plugins = Array<String | Entry>`; `Config.Info.plugins` in `dist/config.d.ts`).

Accepted string forms (docs /docs/plugins/): bare package name, `name@version`,
scoped name, relative path (`./plugins/local`, resolved **from the config file
containing the entry**), absolute path, `file:///...` URL. Object form:
`{ "package": "/abs/dir" | "./rel" | "pkg@ver", "options": {...} }`.
Configured local paths **must be directories** (a file path is skipped). `-id` /
`*` / `.*` prefix controls disable-all/prefix-match (docs).

Autoload: every discovered `.opencode/plugins/` directory contributes direct
`.ts`/`.js` files and immediate plugin package subdirectories - project-level
`<project>/.opencode/plugins/` and global `<config-dir>/plugins/`
(i.e. `~/.config/opencode/plugins/`). A `plugins/` dir beside a project-root
`opencode.json` is NOT auto-discovered (docs /docs/plugins/#discover).

Minimal local dir shapes (both proven live):

1. `package.json` with `name` + `exports` (e.g. `{ "name": "probe-plugin", "type": "module", "exports": { ".": "./index.js" } }`)
   -> loaded via exports, like a published package. Entry point logged by the server:
   `loading plugin id=/tmp/opencode/proj/.opencode/plugins/probe entrypoint=file:///tmp/opencode/proj/.opencode/plugins/probe/index.js`.
2. No `package.json`: root file names `server` (else `index`), `tui`, `rpc` with
   `.ts`/`.tsx`/`.js` extension are used (`@opencode/plugin` `dist/host.d.ts`:
   `Entrypoints { server?, tui?, rpc?, gui? }`, `resolve(input: Target)`;
   `packageID`: local dir's name when no package.json name). Proven: proj3 with only
   `index.js` loaded and ran setup.

`@opencode/plugin` import resolution for a local plugin dir (proven):

- Plugin dir WITHOUT local node_modules: the static
  `import { Plugin } from "@opencode/plugin"` **succeeds** - the host injects its
  bundled SDK. (`import.meta.resolve("@opencode/plugin")` inside the plugin returns
  `ERR:Cannot find package '@opencode/plugin'`, i.e. injection is not plain Node
  resolution; the import specifier is rewritten/aliased by the host loader.)
- Plugin dir WITH `node_modules/@opencode/plugin` (proj2, symlinked to the 2.4.1
  tarball): `import.meta.resolve` returns
  `file:///tmp/opencode/sdk/package/dist/promise/index.js` - the plugin-local copy
  wins. So the plugin package should declare and install its own
  `@opencode/plugin@2.4.1` dependency to pin the SDK version.

Observed probe-log facts (proj, autoloaded; proj2, config entry):

```
{"ev":"setup","options":{},"location":{"directory":"/tmp/opencode/proj","project":{"id":"eb5a...","directory":"/tmp/opencode/proj","canonical":"/tmp/opencode/proj"}},"app":{"name":"desktop","version":"2.4.1","channel":"latest"}}
{"ev":"setup","options":{"from":"config-entry"}, ...}   (proj2)
{"ev":"tools","hasDelegate":true,"ids":["delegate_to_mistral_vibe"]}
```

## (c) Tool registration, execute context, naming rule (@opencode/plugin@2.4.1 typings)

SDK (promise API), `/tmp/opencode/sdk/package/dist/promise/plugin.d.ts`:

- `interface Plugin { readonly id: string; readonly setup: (context: Context) => Promise<Cleanup | void> | Cleanup | void }`,
  `define(plugin: Plugin): Plugin` (lines 62-67). `Cleanup = () => Promise<void> | void` (line 62).
- `interface Context` (line 26): `app: App {name, version, channel}`;
  `location: Location.Info`; `options: PluginOptions` (line 29, see (j));
  domains: `agent aisdk command credential event experimental integration mcp model
  generate(deprecated) permission plugin provider reference rpc session shell skill
  storage tool vcs websearch worktree`.

Tools, `dist/promise/tool.d.ts`:

- `ToolDomain { transform: Transform<ToolEditor>; reload(): Promise<void>; list(): Promise<readonly (Info & { id: string })[]>; hook: Hooks<ToolHooks> }` (line ~64).
  `Transform<T> = (cb: (input: T) => void) => Promise<Registration>`, `Registration { dispose(): Promise<void> }` (`dist/promise/registration.d.ts`).
- `ToolEditor { list(); get(id); namespace(namespace: Tool.Namespace); add(tool: Info); update(id, fn); remove(id) }`.
- `ToolContext extends Omit<Tool.Context, "progress" | "cancel">` (line 9) adds:
  - `readonly signal: AbortSignal` (line 16) - aborts when the call is interrupted /
    the user stops the call (reading the property opts into cooperative stop);
  - `readonly progress: (update: Tool.Metadata) => Promise<void>` (line 17).
- `Info = Omit<Tool.Info, "execute"> & { execute: (input, context: ToolContext) => Promise<Tool.Result> }` (line ~19).

`@opencode/schema@2.4.1` `dist/tool.d.ts` - the wire/executor types:

- `Tool.Context` (lines 22-35): `readonly sessionID: Session.ID` (line 23),
  `readonly agent: Agent.ID` (24), `readonly messageID: SessionMessage.ID` (25),
  `readonly id: CallID` (26), `progress`, `cancel?`, `readonly codemode?: boolean` (34).
  **There is NO directory/worktree/cwd field on the tool context** - see (f).
- `Tool.Metadata = Readonly<Record<string, any>>` (line 4) - progress update payload.
- `Tool.Options` (lines 40-51): `{ namespace?: string; permission?: string; codemode?: boolean | { pinned?: boolean; description?: string; input?: CMInput; output?: CMOutput }; pinned?: boolean (deprecated) }`.
- `Tool.Result` (lines 86-90): `{ output?: ...; content?: string | ReadonlyArray<Content>; metadata?: Metadata }`.
  `Content = { type: "text", text } | { type: "file", uri, mime, name? }` (TextContent/FileContent).
- `Tool.Error` (line 60): `Schema.Class` tagged `Tool.Error` with `{ message: string; error?: Defect; metadata?: Record<string, unknown> }` - the execute rejection type.
- `Tool.Info` (lines 92-99): `{ name; input: ValueSchema; freeform?: Freeform; description; execute; output?; options? }`.
  `ValueSchema = Schema.Codec | StandardSchemaV1 | JsonSchema.JsonSchema` - plain JSON
  Schema objects are accepted for `input`.
- `Freeform = { type: "text" } | { type: "regex", pattern } | { type: "lark", grammar }` (lines 9-19).

Effective tool naming rule: `editor.add({ name, options: { namespace } })` yields
effective id = `name` when no namespace is set, else `<namespace>_<name>`; dots in
namespaces and unsupported characters in names become `_` (docs server page: "Use
`update` and `remove` with the effective tool name, including its namespace
(`acme_greeting` above). Dots in namespaces and unsupported characters in tool names
become `_`").

PROVEN live: probe registered `editor.add({ name: "delegate_to_mistral_vibe", ... })`
with no namespace; `await ctx.tool.list()` returned ids including exactly
`delegate_to_mistral_vibe` (probe-log `{"ev":"tools","hasDelegate":true,"ids":["delegate_to_mistral_vibe"]}`),
next to builtins `patch edit glob grep read write shell webfetch question skill subagent ...`
and namespaced builtins `opencode_session_rename`, `opencode_worktree_create`, etc.
So a namespace-less add with name `delegate_to_mistral_vibe` yields exactly that tool id.

`codemode` option (W1 Q5): default when unset is direct listing to the model;
`codemode: true` puts the tool in the Code Mode (`execute`) catalog instead
(docs /docs/tools/#execute: denying `execute` "lists its tools directly"; MCP servers
default to codemode catalog, `codemode: false` lists them directly). For
`delegate_to_mistral_vibe` the orchestrator model must invoke it directly by name, so
leave `codemode` unset (or `false`). `codemode` may also be an object
`{ pinned?, description?, input?, output? }` for a custom Code Mode schema.

## (d) ctx.permission.assert / reply (typings + wire + live behavior)

`dist/promise/permission.d.ts`:
`PermissionDomain = Pick<PermissionApi, "list" | "get" | "reply"> & { hook; assert }` where
`assert: (input: typeof AssertInput.Encoded) => Promise<void>` - "Evaluates the
session's permission rules and, when approval is required, prompts the user and waits
for the reply. Resolves when allowed. A deny rule or a rejection with feedback rejects
with a `Tool.Error` carrying the reason. A plain rejection rejects with an error that
ends the current step; rethrow it rather than returning it as tool output."

`dist/permission.d.ts` - `AssertInput` Encoded fields (exact):

```
{ sessionID: brand<String,"SessionID">            (required)
  agent?: brand<String,"Agent.ID">                (optional; defaults to the session's agent)
  action: String                                  (required, FREE STRING - no enum)
  resources: Array<String>                        (required)
  save?: Array<String>                            (optional)
  metadata?: Record<String, Unknown>              (optional)
  source?: { type: "tool"; messageID: String; id: String }   (ONLY variant; optional)
}
```

(`@opencode/schema@2.4.1` `dist/permission.d.ts`: `Source` union has exactly one
member `{type:"tool", messageID, id}` (lines 7-12); `Reply = "once" | "always" | "reject"`
(literals, line 37); `Effect = "allow" | "deny" | "ask"` (line 288);
`Rule = { action: String; resource: String; effect: Effect }` - action/resource are plain
strings, line 292-296.)

Wire confirmation (openapi-full.json): `POST /api/session/{id}/permission` body
`{ action: string, resources: string[], save?: string[], metadata?: object,
   source?: Permission.Source, agent?, id? }`, required only `action`,`resources`;
returns `{ data: { id: Permission.ID, effect: "allow"|"deny"|"ask" } }`.
`POST /api/session/{id}/permission/{requestID}/reply` body `{ decision: Permission.Reply,
message? }`. Component schemas: `Permission.Source` = only `{type:"tool",messageID,id}`;
`Permission.Reply` enum `["once","always","reject"]`; `Permission.Effect` enum
`["allow","deny","ask"]`.

`ctx.permission.reply({ sessionID, requestID, decision })` - decision values exactly
`once` / `always` / `reject` (typings line 37; live: reply with `{"decision":"forever"}`
=> HTTP 400 `Expected Permission.Reply at ["decision"]`; `once`/`always`/`reject` accepted).
Binary option ids for the UI prompt: `once` (kind `allow_once`, label "Allow once"),
`always` (`allow_always`), plus `reject_once` / `reject_always` (string counts 3/3/2).

Semantics (docs /docs/permissions/ + /docs/build/plugins/server/ + live):

- Rules are evaluated last-match-wins over `action`/`resource` wildcard patterns
  (`*`, `?`; `*` spans `/`; a shell pattern ending in ` *` also matches the bare
  command). Any `deny` denies; else any `ask` asks; else allowed. Base policy for every
  agent starts with `{ action: "*", resource: "*", effect: "allow" }` plus `.env` read
  asks - CONFIRMED live: with no rules configured, `permission.create` for
  `read`, `shell`, AND a custom action `vibe.delegate_custom` all returned
  `{"effect":"allow"}`. So `assert` resolves silently under the default base policy;
  the plugin must assert explicitly and rely on configured/session rules to prompt.
- `save` lists the patterns that may be persisted as project-scoped saved approvals
  when the user replies `always` ("Allow always ... save the tool's proposed patterns
  for the project"). `save: []` => nothing can ever be persisted. Live: saved list
  (`GET /api/permission/saved`) stayed `{"data":[]}` across `save:[]` requests and
  once/reject replies (and also after an `always` reply with `save:["*"]` via the raw
  API - persistence is driven by the client flow; with `save: []` it is impossible by
  construction).
- `metadata` is free-form `Record<string, unknown>`, passed to permission prompts and
  to `permission.hook("evaluate")` (evaluation payload includes
  `sessionID/agent/action/resources/metadata/source/effect/message`).
- `reject` also rejects every other pending permission request in that session.
- `policies` (config key, actions `provider.use|tool.use|integration.connect|...`)
  hard-deny after rules+saved approvals and can never grant.
- `ctx.session.update({ sessionID, permissions: Ruleset })` replaces session-scoped
  rules (evaluated after agent rules); child sessions inherit rules at creation.

## (e) context.progress signature

`ToolContext.progress: (update: Tool.Metadata) => Promise<void>` where
`Tool.Metadata = Readonly<Record<string, any>>` (schema tool.d.ts line 4). So the
payload is an arbitrary record; the only documented/observed field is
`status` (docs example: `await context.progress({ status: "greeting" })`). There is
NO typed `percentage` or richer field in the 2.4.1 contract - extra keys are accepted
by the type but not documented; the plugin should send `{ status }` only and treat
anything richer as unsupported. (Raw Tool.Context uses an Effect-based
`progress: (update: Metadata) => Effect<void>`; the promise API wraps it.)

## (f) ctx.location vs the session's directory/worktree (W1 Q1)

- `ctx.location: Location.Info` = `{ directory: AbsolutePath; workspaceID?: Workspace.ID; project: { id: Project.ID; directory; canonical } }`
  (`@opencode/schema@2.4.1` `dist/location.d.ts`, Info class lines 15-33). Docs:
  "the location where this plugin instance is loaded ... NOT the location of every
  session". Observed: plugin configured in `/tmp/opencode/proj/opencode.json` got
  `ctx.location.directory = "/tmp/opencode/proj"` while a session created with
  `location: { directory: "/tmp/opencode" }` reported `session.location.directory = "/tmp/opencode"` -
  they differ; never use `ctx.location.directory` as the session cwd.
- `Tool.Context` has NO directory/worktree field (see (c)) - the only session-derived
  fields are `sessionID`, `agent`, `messageID`, `id`, `codemode?`, plus `signal`/
  `progress` added by the promise API.
- Resolution path: `const s = await ctx.session.get({ sessionID: context.sessionID })`;
  `Session.Info.location = { directory: AbsolutePath; workspaceID?: Workspace.ID }`
  (schema `dist/session.d.ts` line 152-155) and `Session.Info.subpath?: RelativePath`
  (line 162). `location.directory` is the session's working directory (the worktree
  directory when the session runs in a worktree). Live: `POST /api/session` with
  `{"location":{"directory":"/tmp/opencode/proj"}}` then `GET /api/session/{id}` =>
  `{"location":{"directory":"/tmp/opencode/proj"},"subpath":null,...}`.
- Worktree inventory: `ctx.worktree.list({ projectID })` /
  `ctx.location.project.id` (WorktreeDomain extends WorktreeApi; wire `GET /api/worktree?projectID=...`
  => `Worktree.Directory[] { directory, strategy? }`; entries `Worktree.ListEntry { directory, type: "root"|"worktree" }`).

Recommended resolution for the plugin's cwd: `ctx.session.get({ sessionID: context.sessionID })`
-> `.location.directory`, then exists/is-dir/realpath/containment validation (architecture
section 5); never `ctx.location.directory`.

## (g) setup() cleanup and unload semantics

- `setup` may return `Cleanup = () => Promise<void> | void`; it runs when the plugin
  unloads (docs lifecycle section).
- Every `transform`/`hook` returns a `Registration` with `dispose(): Promise<void>`;
  disposal is idempotent and "unloading the plugin also disposes its registrations"
  (docs). `reload()` replays active transforms in order WITHOUT rerunning setup.
- PROVEN live: on config reload and on `opencode service stop`, each probe logged
  `{"ev":"cleanup"}` then `{"ev":"disposed"}` (after `await reg.dispose()`), i.e. the
  returned cleanup ran and the tool registration was disposed on unload.

## (h) Headless, non-billable verification commands

All run against the isolated env (substitute the real config only at install time, W7):

- `opencode --version` => `opencode v2.4.1`.
- `opencode plugin list` (run with cwd = project) - PROVEN output:
  `ID  VERSION  SOURCE` / `probe-plugin  local  /tmp/opencode/proj/.opencode/plugins/probe`.
  `--builtin` adds builtins. Package plugins are managed via `plugin add/check/update/remove`
  (those write the GLOBAL config - do not use them in tests; use project config instead).
- `opencode api get /api/plugin` (opId `plugin.list`) - per-location plugin list
  (`Plugin.Info { id, source: {type: builtin|package|local, ...}, features, state }`).
  Note: the HTTP endpoint defaults to the service's own location; the CLI `plugin list`
  uses the cwd - prefer the CLI.
- `opencode debug config` - lists config sources incl. project `opencode.json` document
  with its parsed `plugins` entries (proven).
- `opencode api get /openapi.json` - full HTTP API spec (no `/api/tool*` route exists
  in 2.4.1; tool listing is plugin-side only via `ctx.tool.list()`, or visible to the
  model in a session). So the headless proof of the exact tool id is a probe plugin
  logging `ctx.tool.list()` ids (done: `delegate_to_mistral_vibe`), or an agent
  session's tool set.
- Server control: `opencode service start|status|stop|restart`, `opencode serve
  --port N --hostname 127.0.0.1 [--stdio]`, `opencode --standalone <cmd>` (private
  server, dies with the command), `opencode api <opId | METHOD path> [-d json]
  [--param k=v]` (opIds like `session.create`, `session.get`, `plugin.list`,
  `permission.request.list`; paths are `/api/...`).
- `opencode session list`, `opencode api post /api/session -d '{"title":..,"location":{"directory":..}}'`
  creates a session WITHOUT any model call (non-billable; used here for permission/
  location tests). NEVER `opencode run <dir> --prompt ...` in research/tests (billable).
- Isolation env for tests: `OPENCODE_CONFIG_DIR`, `OPENCODE_DB` (file path, not dir),
  `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` (verified via
  `opencode debug paths`: config and db redirected; `tmp` follows TMPDIR).

## (i) CRITIC: assert action vocabulary, resources format, metadata, custom actions

- `action` is a **free string** everywhere: AssertInput `action: Schema.String`,
  wire `"type":"string"`, `Rule.action: String`. No closed vocabulary is enforced by
  schema or runtime. Docs /docs/permissions/: "V2 action names are strings, so plugins
  may define more actions"; the server-plugin docs example itself asserts
  `action: "deploy"`. Live proof: `permission.create` with `action: "vibe.delegate_custom"`
  returned 200 `{"effect":"allow"}` (not an error). **Custom/unknown actions are
  allowed and simply match rules by wildcard** - so the fail-closed unknown-operation
  path must be implemented plugin-side (deny without prompting), not by relying on
  assert rejecting unknown actions.
- Built-in action vocabulary (docs /docs/permissions/#actions table) and their
  `resources` format (resources is always `string[]`; each entry is the per-action value):
  - `read` - location-relative internal path or canonical absolute external path
  - `edit` - target path for edit/write/patch (patch asserts every affected path)
  - `glob` - the glob pattern; `grep` - the regex, not the search path
  - `shell` - each scanner-produced command string (compound commands may produce several)
  - `subagent` - target agent ID; `skill` - skill ID; `question` - `*`
  - `webfetch` - URL; `websearch` - query; `generate_image` - `providerID/modelID[#variant]`
  - `external_directory` - canonical external directory boundary, normally ending `/*`
    (checked for read/edit outside the active Location and its non-root project
    worktree; allowed by default)
  - `<server>_<tool>` - `*` for an MCP tool (unsupported chars become `_`)
  - `opencode_list_mcp_resources` - MCP server name;
    `opencode_read_mcp_resource` - `<server>:<uri>`
  - `execute` - `*` (deny removes Code Mode; nested tools still enforce their own rules)
  - `doom_loop` and `lsp` are NOT current V2 core actions.
- `metadata`: free-form `Record<string, unknown>` (AssertInput; wire `"type":"object"`),
  shown in prompts and in the `evaluate` hook payload. No schema constraints.
- `source`: only `{ type: "tool", messageID, id }` (messageID/id = the tool call's
  `context.messageID` / `context.id`).
- `resources`: `string[]` (wire `{"type":"array","items":{"type":"string"}}`), required
  (possibly empty? `action`+`resources` are the only required keys; pass at least `["*"]`
  for resource-less actions like `question`/`execute`).
- Matching: whole-value wildcards `*` (spans `/`) and `?`; case-insensitive on Windows;
  backslashes normalized; `~`/`$HOME` expanded for read/edit/external_directory
  resources at config load; shell resources stay raw command text. Last matching rule
  wins; deny beats ask beats allow across multiple resources; saved approvals are
  project-scoped allow rules that never override a configured deny.

## (j) CRITIC: config `options` -> ctx.options plumbing

- Config schema: `plugins` entry object form `{ package: string, options?: Record<string, unknown> }`
  (`@opencode/schema@2.4.1` `dist/config/plugin.d.ts`, Entry class).
- SDK: `Context.options: PluginOptions`, `PluginOptions = Readonly<Record<string, any>>`
  (`dist/options.d.ts` line 1; `dist/promise/plugin.d.ts` line 29).
- PROVEN live: project config
  `"plugins": [{ "package": "/tmp/opencode/proj2/.opencode/plugins/probe2", "options": { "from": "config-entry" } }]`
  => probe2 setup logged `"options":{"from":"config-entry"}` verbatim. Autoloaded
  plugin (no entry) => `"options":{}` (empty object, not undefined). String-form
  entries have no options. So `ctx.options?.concurrency` etc. read in `setup` works
  exactly as planned; JSON values only (Record<string, unknown>).

## W1 open questions from architecture.md section 8 - answers

1. Session cwd: `Tool.Context` has no directory field; use
   `ctx.session.get({ sessionID: context.sessionID }).location.directory`
   (`Session.Info.location.{directory, workspaceID?}`, subpath). Never
   `ctx.location.directory` (plugin instance location; proven to differ from
   session location). See (f).
2. `assert` resolves on allow; deny rule or rejection-with-feedback rejects with
   `Tool.Error` carrying the reason; plain rejection rejects with a step-ending error -
   rethrow, do not return as tool output. `reply` decisions: `once` | `always` | `reject`
   (runtime-validated; anything else => 400). See (d).
3. `progress(update: Tool.Metadata)`, `Metadata = Record<string, any>`; only `status`
   is documented; no typed percentage. See (e).
4. `@opencode/plugin` resolution: plugin-local `node_modules/@opencode/plugin` wins
   when present (pin 2.4.1 there); otherwise the host injects its bundled SDK
   (static import works, `import.meta.resolve` fails). Minimal local dir:
   package.json name+exports, or root `index.{ts,js}` / `server.{ts,js}` without
   package.json. Configured local paths must be directories; relative paths resolve
   from the config file's dir. See (b).
5. `options.codemode`: unset/false = direct tool listing to the model (what we want);
   `true` = Code Mode catalog only; object form `{pinned, description, input, output}`
   customizes the Code Mode view. Deprecated top-level `pinned` still accepted. See (c).
6. Headless tool/plugin listing: `opencode plugin list` (cwd-scoped, shows local
   plugins), `opencode api get /api/plugin`, `opencode debug config`, plus a probe
   plugin logging `ctx.tool.list()` ids; no HTTP tool-list route in 2.4.1. See (h).

## Gaps / notes for W2

- Runtime keys of the execute `context` object were not observed without a billable
  model call; the 2.4.1 typings above are authoritative for field names
  (`sessionID, agent, messageID, id, codemode?, signal, progress`).
- `progress` accepts any record type-wise, but only `status` is documented; do not
  rely on `percentage` etc.
- `opencode api get /api/plugin` ignores a `--param location[directory]=...` override
  and reports the service's own location; use CLI `plugin list` from the project cwd.
- HTTP API requires auth except when driven through `opencode api` (which uses the
  service credentials); direct `curl` to `opencode serve` gets 401.
- `OPENCODE_DB` must be a file path, not a directory (directory => SQLite
  "unable to open database file" and standalone server fails readiness).
