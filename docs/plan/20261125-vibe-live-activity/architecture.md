# Architecture - plan 20261125-vibe-live-activity

Revision 2 (CONFIRMED, gem-planner W2 consolidation gate, 2026-11-25, HEAD
dfd9316). All rev-1 open probes are closed by live-proven evidence in
`research/tui-api.md`, `research/rpc.md`, `research/acp-mapping.md`,
`research/security-testing.md` (plus raw `*-probes.jsonl`). This revision has
zero TBDs; where rev 1 was wrong, the CORRECTION is marked and the live
evidence is cited. Supported-version statement: **opencode v2.4.1, V2 plugin
API only** (`@opencode/plugin@2.4.1`). Windows OpenCode is out of scope.

## 1. Objective and hard boundaries

Objective: real-time visibility into Mistral Vibe while it executes tasks
delegated through `delegate_to_mistral_vibe`, rendered in the OpenCode TUI.

- (A) The existing server plugin keeps owning the tool, the Vibe subprocess
  lifecycle, ACP sessions, permissions, cancellation, result and cleanup.
  Nothing in the existing execute path changes behavior except the single
  adjudicated privacy fix in `opencode-plugin/src/progress.ts:117-120`
  (section 9.3); activity publishing is additive.
- (B) A shared typed RPC contract carries normalized activity events from the
  server plugin to any connected client (the TUI plugin).
- (C) A new TUI entry of the same package renders a live panel
  (`opencode-acp-client.vibe-activity`) in the `session.panel` slot, with a
  `/vibe-activity` slash command and a `ctrl+shift+v` bind when free.
- The TUI must NEVER spawn a second Vibe process and never touch ACP; the
  server plugin and tool keep working when the TUI entry fails to load
  (proven, section 2.8).
- Hard rules inherited from the repo: no new ACP client/agent/model
  integration; no Mistral API calls; no credential reads; no thought-content
  exposure anywhere (display, persist, forward) - GLOBAL per orchestrator
  adjudication, includes the existing progress.ts path (section 9.3); no
  network/listen/exec*; ASCII only; no billable Vibe inference in tests; do
  not upgrade opencode or `@opencode/plugin`; the user's `/vibe` command is
  untouched (slash name is `/vibe-activity`).

## 2. opencode v2.4.1 API verdict (live-proven; supersedes rev 1 section 2)

Evidence: `research/tui-api.md` (14 throwaway packages in /tmp/opencode, pty
runs, probe log `tui-api-probes.jsonl`), `research/rpc.md` (serve + driver
probes, `rpc-probes.jsonl`), typings in
`opencode-plugin/node_modules/@opencode/{plugin,client,schema}@2.4.1/dist`,
binary `/home/vlad/.opencode/bin/opencode` (v2.4.1). User config md5
`7a8b27348638b9421dbc9bb6e0f1707a` unchanged across all probes.

### 2.1 Package/entrypoint resolution (CORRECTION to rev 1)

- The TUI entrypoint is resolved by SUBPATH resolution, exactly like the
  server entry: with `exports` present, `exports["./tui"]` must point at the
  TUI entry (any of .js/.ts/.tsx/.jsx, any path); without `exports`, the
  conventional root file `tui.*` is used. The top-level `"tui"` field is NOT
  an entrypoint resolver in 2.4.1 - it only feeds a reported feature flag
  (proven: probe-field/probe-field2 loaded the server but NOT the tui entry
  when only the field was set). The `"rpc"` field is dead config: nothing
  consumes `features.rpc`, and the `./rpc` entrypoint is never loaded by
  `serve` (proven three ways, research/rpc.md (a)).
- LOCKED: `exports: { ".": "./dist/index.js", "./tui": "./dist/tui/index.js" }`.
  NO top-level `"tui"` or `"rpc"` fields are added.
- Plugin ids must be unique per package: two packages calling `Plugin.define`
  with the same id - the second target is skipped entirely (observed).

### 2.2 Host module rewriting and JSX build (PROVEN)

- In TUI-loaded code the host rewrites `@opencode/plugin/tui` (and
  `/index`, `/plugin`, `/solid`, `/context` variants) and
  `@opentui/solid{,/components,/jsx-runtime,/jsx-dev-runtime}`,
  `solid-js{,/store}` to bundled chunks; a bun plugin transpiles
  `.tsx/.jsx` source with a Solid JSX transform. The plugin therefore does
  NOT need these peers at runtime.
- VERDICT: a tsc-built entry with `"jsx": "react-jsx"`,
  `"jsxImportSource": "@opentui/solid"` (emitting
  `import { jsx } from "@opentui/solid/jsx-runtime"`) LOADS AND RENDERS in the
  2.4.1 TUI host (probe-sub2/c: `tui-module-loaded`, slot renders, marker
  string present in the pty capture). Source `.tsx` entries also work. Do not
  call `jsx(...)` at module scope (`No renderer found`); create elements only
  inside `render`/setup-with-renderer.
- `solid-js`, `@opentui/solid`, `@opentui/core` are added as devDependencies
  (types only) for local typechecking; the host provides the runtime. This is
  the approval record for the types-only devDeps (no runtime dep, no
  `@opencode/plugin` upgrade).

### 2.3 TUI Context surface used

`Context = { options, location, app, renderer, client, data, attention, theme,
themeMode, markdown, keymap, storage, ui }` (`dist/tui/context.d.ts`).

- `ui.slot(claim)` with exactly one placement key; `SlotMap["session.panel"]:
  PanelInput = { name, sessionID, width, presentation: "panel"|"fullscreen",
  focused, focus(), close(), toggleFullscreen() }`.
- `ui.panel.open(name, {presentation?}): boolean`, `close()`,
  `current(): {name, sessionID} | undefined` (per-plugin).
- `ui.router.current(): {type:"home"} | {type:"session", sessionID} | ...`.
- `keymap.layer(factory)` with `KeymapCommand { id?, title?, group?, enabled?,
  bind?: false|string, palette?: true, slash?: {name, aliases?, arguments?},
  run(input?, event?) }`; `keymap.commands()`, `shortcuts(id)`, `dispatch(id)`,
  `pending()`, `active()`, `mode.current()/push()`; layers accept
  `mode`, `target?: () => Renderable|null`, `priority?`.
- `storage.memory(key, {initial})` sync ephemeral (allowed for pure UI
  state); `storage.store(key, {initial})` is DURABLE TO DISK (path
  `.../tui/plugin.<id>.<key>.json`) - NEVER used for activity.
- `data.on(type, handler)` accepts `` `rpc.${string}` ``;
  `context.client.rpc(def)` = per-method fns + `events.on(name, handler)` /
  `events.subscribe(name): AsyncIterable` filtering the shared SSE stream.

### 2.4 session.panel semantics (live)

- `ui.panel.open` returns FALSE during setup (registry not active yet) and on
  a home route; it works from a session route (event handlers qualify).
- Multiple claimants on `append: "session.panel"` all receive the same
  `PanelInput` (`name`, `width` 80 at COLUMNS=120, `presentation`, `focused`);
  each claim gates its render on `input.name` (builtin `opencode.diffs` gates
  on `name === "diff"`).
- `focus()` sets `focused: true`; `close()` only releases the panel - it never
  cancels anything. The host owns the final presentation (observed
  `"fullscreen"` even when `"panel"` was requested at 120 cols); treat
  `presentation` as a hint and `width` as host-allocated.

### 2.5 keymap / slash / bind semantics (live)

- Slash commands come from `keymap.layer` commands with `slash: {name}` (no
  `context.command` on the TUI side); asserted headlessly via
  `keymap.commands()` (lists every reachable command with `slash`/`bind`/
  `palette` fields).
- Bind format: `+`-joined modifiers+key (`ctrl+shift+v`, `alt+v`); comma =
  key sequence. `ctrl+shift+v` has 0 matches in the stock 2.4.1 binary.
- Duplicate binds do NOT throw: `shortcuts(id)` returns the bind for every
  command; `keymap.active()` resolves conflicts - the higher-`priority` layer
  wins the key, shadowed commands stay reachable via slash/palette/
  `dispatch(id)` (all proven live). Conflict-check method for w7: register
  the command plus a same-bind probe in a `priority:10` layer and assert
  `keymap.active()` ownership; prefer `active()` over pty key injection
  (legacy terminals cannot distinguish ctrl+shift+v from ctrl+v).
- Fallback path (guaranteed): slash `vibe-activity` + `palette: true` +
  `keymap.dispatch(id, input)`.

### 2.6 Non-billable TUI-load verification recipe (for w7; from research/tui-api.md (f))

Isolated env (`OPENCODE_CONFIG_DIR`, `OPENCODE_DB` file path, `XDG_*` into
/tmp/opencode throwaways): `opencode --version` => 2.4.1; `opencode serve
--port 4096 --hostname 127.0.0.1` in the probe project; create a session via
`POST /api/session` (cost 0); pty run `timeout --signal=TERM 45 script -qec
"opencode --server http://127.0.0.1:4096 --session <sid>" pty.log` with
`TERM=xterm-256color COLUMNS=120 LINES=40 OTUI_DUMP_CAPTURES=true`; assert on
probe JSONL markers (`tui-module-loaded`, `tui-setup`, `slot-render-*`,
`client-rpc-ping` => `{"pong":42,"via":"server:2.4.1"}`,
`client-server-info` => 2.4.1) plus marker strings in the pty log, plus
`client.server.info()` / `client.rpc(def).ping` round-trip from the TUI
against `serve`. `/api/plugin` returns `data:[]` for config-declared plugins
- do NOT use it for proof. Never `opencode run --prompt`; raw curl gets 401
(use `opencode api` / `@opencode/client`); kill serve and assert no orphans.

### 2.7 Server-side RPC (ctx.rpc.register) - no package field needed

`ctx.rpc: RpcDomain = RpcApi & { register(def, handlers): Promise<RpcRegistration> }`
is always present in the server plugin context; `register` works from any
config-declared server plugin with a plain `exports["."]` entry - NO `"rpc"`
field, NO `./rpc` entrypoint (proven 3 ways). `RpcRegistration = { dispose(),
events: { emit(...) } }`; handler context `{ signal, error }`. Duplicate rpc
ids: last registration wins. Host validates method input
(`rpc.invalid_input`), output (`rpc.invalid_output`) and EMIT PAYLOADS
(emit rejects `SchemaError` - the plugin must catch emit rejections).

### 2.8 RPC event semantics (live) and failure isolation (live)

- Events are BROADCAST to every client connected to the same serve instance
  (3 concurrent clients observed); there is NO per-session/per-location
  server-side scoping of `rpc.*` events in 2.4.1 (`/api/event` takes only
  `types`). Method calls are location-scoped only via the optional
  `?location=` query, which is routing, NOT authorization. Tags in payloads
  are render filters, not access control - security rests on content
  sanitization (section 11).
- Events emitted BEFORE a client subscribes are LOST (SSE is live-only) =>
  snapshot/replay via methods is MANDATORY.
- Disconnect mid-emit cannot throw server-side (fire-and-forget; 60-event
  burst with a mid-burst unsubscribe => 0 errors).
- `dispose()` stops method serving but a RETAINED registration's
  `events.emit` STILL broadcasts after dispose (proven) => plugin cleanup
  must set its own closed flag and stop calling emit (null the reference).
- No host payload size limits (5 MB method input and 1 MB event round-tripped)
  => the plugin self-caps all payloads (section 6).
- Shared definition pattern (typecheck-proven on BOTH entries): the literal
  `as const satisfies Rpc.PortableDefinition` with a TYPE-ONLY
  `import type { Rpc } from "@opencode/plugin"` - emitted JS has zero SDK
  imports; the TUI entry imports only `@opencode/plugin/tui`. Plain
  JSON-Schema infers `unknown` payload types => narrow locally with type
  guards; the host validates at runtime.
- Failure isolation (research/tui-api.md (h)): a throwing `./tui` entry logs
  WARN `stage=read`/`stage=setup` in opencode.log; the SAME package's server
  entry still loads, `ctx.tool.list()` still works, other plugins unaffected.
  w7 gets a test for this (throwaway package copy with a throwing tui entry).

## 3. Locked package layout

```
opencode-plugin/
  package.json     deps unchanged (@opencode/plugin 2.4.1 exact,
                   opencode-acp-client file:..); exports becomes
                   { ".": "./dist/index.js", "./tui": "./dist/tui/index.js" };
                   NO top-level "tui"/"rpc" fields;
                   devDependencies ADD (types only): solid-js, @opentui/solid,
                   @opentui/core
  tsconfig.json    ADD "jsx": "react-jsx", "jsxImportSource": "@opentui/solid";
                   include extended to "src/**/*.ts" + "src/**/*.tsx"
                   (outDir dist => tui entry lands at dist/tui/index.js)
  src/index.ts     server entry: existing tool registration + NEW
                   ctx.rpc.register(VIBE_ACTIVITY_RPC, handlers) in setup
                   (+ cleanup: closed flag, null registration, dispose)
  src/rpc.ts       SHARED portable RPC definition: pure JSON-Schema literal,
                   `as const satisfies Rpc.PortableDefinition`, type-only SDK
                   import; importable by BOTH entries; zero runtime SDK import
  src/activity/
    store.ts       bounded per-invocation activity store (section 6)
    sanitize.ts    layer-2 sanitize (redact + ANSI strip + control chars + caps)
    publisher.ts   throttled/coalescing FIFO publisher (section 8)
    session.ts     per-invocation wiring: invocationId, opencodeSessionID,
                   status transitions, closed flag
  src/execute.ts   wires facade onActivity -> sanitize -> store.append ->
                   publisher -> registration.events.emit (additive; result and
                   permission paths unchanged)
  src/progress.ts  ONLY change: agent_thought_chunk case -> neutral
                   "Reasoning" indicator (section 9.3, GLOBAL DoD 16)
  src/tui/
    index.ts       TUI entry: default export Plugin.define({ id, setup })
                   from "@opencode/plugin/tui"; slot claim + keymap layer +
                   rpc client, each registration individually try/catch'd
    client.ts      race-safe subscribe-then-snapshot + seq dedupe, per-
                   invocation models, auto-open rules
    panel.tsx      Solid panel component claiming "session.panel"
  tests/
    unit/{rpc,store,sanitize,publisher,session-wiring,execute-activity,
         index,execute,progress}.test.ts, unit/tui/{client,panel,grep}.test.ts(x)
    integration/{loading-activity,rpc-serve-activity,publish-activity,
                 e2e-activity}.test.ts
    helpers/       manual timers, mocked contexts, serve-probe driver
```

Import-direction rules: `src/tui/**` NEVER imports `opencode-acp-client`,
`node:child_process`, spawn/exec, net/http, or `listen()` (grep-enforced);
`src/rpc.ts` is importable by both entries; the core mapping lives in
`src/vibe/activity.ts` so `tests/unit/vibe-imports.test.ts` (BFS from
`src/vibe/index.ts`) stays the sole tui/cli exclusion enforcement and stays
green.

## 4. Component structure and data flow

```
vibe-acp subprocess (untrusted output)
  -> ACP session/update -> src/acp/client.ts dispatch (:440)
  -> src/vibe facade onUpdate (:334-342) -> NEW core mapper
     src/vibe/activity.ts -> onActivity(ActivityEvent)   [sanitize layer 1]
  -> plugin execute.ts wiring (invocationId + opencodeSessionID tagging)
  -> src/activity/sanitize.ts                            [sanitize layer 2]
  -> src/activity/store.ts append (seq assigned BEFORE emit, ring, closed)
  -> src/activity/publisher.ts (coalesce/throttle, strict FIFO, final flush)
  -> registration.events.emit("activity", wireEvent)  (emit errors caught)
  -> OpenCode event bus, type "rpc.opencode-acp-client.vibe-activity.activity"
  -> TUI: context.client.rpc(DEF).events.on("activity") + listInvocations/
     getSnapshot/getEventsAfter/getLatestState/handshake
  -> TUI local model (dedupe by (invocationId, seq), per-invocation)
  -> Solid panel in session.panel
```

The store lives in the server plugin process (long-running), so TUI
reloads recover via snapshot+replay (section 7.4). Nothing is written to
disk anywhere on this path.

## 5. Locked ActivityEvent model (core, src/vibe/activity.ts)

Base: `{ invocationId: string, at: number (ms), sessionId?: string }`.
`invocationId` = `crypto.randomUUID()` minted once per facade instance at
`createVibeAgent` entry, exposed as `agent.invocationId`; every event carries
it. The WIRE event additionally carries `opencodeSessionID: string` and
`seq: number` (assigned by the store at append, before emit).

Union of 25 types (locked from research/acp-mapping.md section 7):

- Lifecycle (9, emitted by the facade): `invocation_started`,
  `process_started {pid}`, `acp_initialized {protocolVersion, agentName,
  agentVersion}`, `session_created {sessionId, cwd}`, `prompt_submitted`,
  `completed {stopReason}`, `cancelled`, `failed {message}`,
  `process_exited {code, signal, intentional}`.
- Assistant (4): `assistant_chunk {delta}`, `assistant_completed {text}`,
  `reasoning_activity {active: boolean}` - NO text field exists,
  `plan_updated {entries: [{content, status, priority}]}` (full replacement).
- Tool (4): `tool_started {toolCallId, title, kind, status}`,
  `tool_updated {toolCallId, status?, title?, kind?, path?, diff?}`,
  `tool_completed {toolCallId}`, `tool_failed {toolCallId, message?}`;
  `diff = {path, oldText: string|null, newText, added, removed}`.
- Permission (4, informational only): `permission_requested`,
  `permission_approved`, `permission_rejected`, `permission_timed_out`, each
  `{requestId, toolCallId, title, kind}`.
- Usage/diagnostic (4): `usage_updated {contextUsed, contextSize, cost:
  {amount, currency} | null}`, `retrying {attempt, message?}` (in the union,
  emitted by no v1 path today), `warning {message}`, `error {message}`.

RPC event JSON schema (in src/rpc.ts): one object schema, base properties
`invocationId` (minLength 1), `at` (number), `sessionId`, `opencodeSessionID`,
`seq` (integer >= 0), `type` (enum of all 25), with per-variant payload
properties via `oneOf` + `additionalProperties: false`.
`reasoning_activity` has exactly `{active: boolean}` - schema-enforceable
thought exclusion (a payload carrying text fails validation). Caps in the
schema: delta/text/message maxLength 4000, diff oldText/newText maxLength
20000 (combined cap enforced at sanitize), title 200, plan maxItems 100 with
entry content maxLength 500, status/priority enums.

## 6. Bounded per-invocation store (opencode-plugin/src/activity/store.ts) - LOCKED bounds

- `InvocationRecord { invocationId, opencodeSessionID, acpSessionId?, status,
  startedAt, updatedAt, closed, closedAt?, lastSeq, events: ActivityEvent[]
  (ring), bytesApprox }`.
- Ring: max 200 events per invocation; monotonic `seq` per invocation
  assigned at append BEFORE emit.
- Retention: completed/cancelled/failed invocations kept 15 min, swept by an
  unref'd interval (nodeTimers); active invocations never expire.
- Invocation count: max 50 tracked invocations; evict oldest completed first;
  active invocations never evicted by count.
- TOTAL MEMORY BUDGET LOCKED: `DEFAULT_MAX_TOTAL_BYTES = 32 MiB` (33554432);
  enforced by `bytesApprox` accounting, eviction oldest-completed-first.
- Payload caps (character caps, surrogate-safe truncation with marker):
  text delta/assistant text/message 4000; diff oldText+newText combined <=
  20000; title 200; message 1000; plan 100 entries x 500 chars.
- `closed` flag set at the terminal lifecycle event; appends after closed are
  dropped (late notifications cannot reopen; the d18b70b turn-closed gate at
  src/state/store.ts:87-88,127,140,178,190-194 stays authoritative and
  untouched).
- Nothing to disk: no `storage.store`, no fs writes, no transcripts.
- API: `append(invocationId, event)`, `listInvocations()`,
  `snapshot(invocationId)`, `eventsAfter(invocationId, seq)`,
  `latestState()`, `close(invocationId, status)`.

## 7. RPC contract (opencode-plugin/src/rpc.ts) - LOCKED

Definition (shared literal, type-only SDK import):

```ts
import type { Rpc } from "@opencode/plugin";
export const VIBE_ACTIVITY_RPC = {
  id: "opencode-acp-client.vibe-activity",
  methods: {
    listInvocations: { input: {}, output: { invocations: InvocationSummary[] } },
    getSnapshot:     { input: { invocationId }, output: { invocation, events: ActivityEvent[] } },
    getEventsAfter:  { input: { invocationId, afterSeq: integer },
                       output: { events: ActivityEvent[] } },
    getLatestState:  { input: {}, output: { invocations: InvocationSummary[] } },
    handshake:       { input: {}, output: { ok: true, plugin: id, version } },
  },
  events: { activity: { schema: <ActivityEvent wire schema, section 5> } },
} as const satisfies Rpc.PortableDefinition;
```

- `InvocationSummary = { invocationId, opencodeSessionID, status, startedAt,
  lastSeq, closed }`. All input/output are plain JSON-Schema objects
  (`additionalProperties: false`, `required` set); plain JSON-Schema infers
  `unknown`, so both entries narrow with local type guards; the host validates
  input/output/emit at runtime.
- Client-visible event type: `rpc.opencode-acp-client.vibe-activity.activity`.
- Emitted JS of src/rpc.ts contains ZERO SDK imports; the TUI entry requires
  only `@opencode/plugin/tui`.

### 7.4 Race-safe subscribe + snapshot (TUI side) - LOCKED

1. `client.rpc(DEF).events.on("activity", handler)` FIRST (buffer by seq).
2. Then `listInvocations()` + per active invocation `getSnapshot(id)` (or
   `getEventsAfter(id, lastSeenSeq)` to resume).
3. Dedupe by `(invocationId, seq)`; apply in seq order per invocation. Because
   seq is assigned at append before emit, subscribe-then-snapshot loses
   nothing (events emitted before subscribe are lost - replay covers them).
   Expired history -> snapshot returns the retained window + latest state; the
   TUI renders "history expired, showing latest".

### 7.5 Server-side publish wiring - LOCKED

- `src/index.ts` setup: `ctx.rpc.register(VIBE_ACTIVITY_RPC, handlers)` once,
  idempotent; handlers serve listInvocations/getSnapshot/getEventsAfter/
  getLatestState/handshake from the store. Cleanup: set the module closed
  flag, null the registration reference, then `registration.dispose()`
  (dispose alone does NOT stop a retained registration's events.emit - proven).
- `src/activity/session.ts`: per-invocation wiring - `invocationId` from
  `agent.invocationId`, `opencodeSessionID` = tool context `sessionID`,
  status transitions incl. `cancelling` on abort before the terminal event.
- `src/execute.ts`: passes `onActivity` into `createVibeAgent` (additive
  alongside the existing `onEvent` -> runLog/progress) and routes events
  sanitize -> store.append -> publisher -> `events.emit("activity", ...)` with
  emit rejections caught; terminal event emitted from the result status in
  try/catch/finally before dispose. Tool id, result schema, semaphore, cwd,
  permission bridge unchanged.

## 8. Publisher (opencode-plugin/src/activity/publisher.ts) - LOCKED rules

- Assistant text chunks coalesced over a 50-100 ms window (concat deltas into
  one `assistant_chunk`, unref'd trailing flush); consecutive identical
  `reasoning_activity` collapsed; usage throttled last-wins in the window.
- Lifecycle transitions, tool events, permission events, errors/warnings are
  ALWAYS immediate.
- Strict FIFO ordering; coalescing merges only adjacent text chunks; the final
  text chunk is always flushed before any terminal event; never reorder,
  never lose final text. `result.ts` final-result path untouched.

## 9. ACP -> activity mapping + facade delta (core)

### 9.1 Total variant mapping (research/acp-mapping.md section 2, locked)

All 19 SDK v1 variants (types.gen.d.ts:2455-2493) map totally:
`agent_message_chunk` -> assistant_chunk; `agent_thought_chunk` ->
reasoning_activity (section 9.2); `tool_call` -> tool_started;
`tool_call_update` -> tool_updated/tool_completed/tool_failed (+ diff from
content[].type "diff", reducer.ts:541-557); `plan`/`plan_update:items` ->
plan_updated; `plan_removed` -> plan_updated []; `plan_update:markdown` ->
IGNORED; `usage_update` -> usage_updated; `notice` error->error,
warning->warning, info->IGNORED; `compaction_update` failed->error,
cancelled->warning, else IGNORED; IGNORED: user_message_chunk,
available_commands_update, current_mode_update, config_option_update,
session_info_update, compaction_summary_chunk, subagent_update,
session_message, session_message_chunk, unknown tags, non-text content
blocks, tool content of type terminal/session. Facade lifecycle points
(acp-mapping.md section 3): invocation_started at createVibeAgent,
process_started {pid}, acp_initialized, session_created, prompt_submitted,
completed {stopReason} (assistant_completed + reasoning_activity{active:false}
flushed first), cancelled, failed {message}, process_exited
{code, signal, intentional}; permission events from the PermissionManager
event stream (requested/approved/rejected/timed_out).

### 9.2 Thought exclusion (DoD 16, GLOBAL)

The mapper's `agent_thought_chunk` case emits `reasoning_activity
{active: true}` and NEVER reads `update.content`; text is discarded at this
single point, before sanitize/caps. No bypass option; no LLM-generated
reasoning summary. Enforcement: core mapper discard + RPC schema
(`reasoning_activity` has only `{active}`, `additionalProperties: false`) +
grep tests + e2e canary (THOUGHT_MARKER in the fake-agent scenario must
appear in NO event/snapshot/log).

### 9.3 progress.ts fix (GLOBAL scope of DoD 16)

`opencode-plugin/src/progress.ts:117-120` today shares the thought case with
`agent_message_chunk` and forwards capped text as `Vibe: <text>`. Replaced
with a separate case: `case "agent_thought_chunk": offer("reasoning",
"Reasoning"); return;` (neutral indicator; `chunkText` never called for
thoughts). This is the ONLY permitted change to progress.ts; its unit test
(`tests/unit/progress.test.ts`) is updated in the same commit.

### 9.4 Additive facade delta (src/vibe/index.ts; onEvent/consumer A unchanged)

1. `VibeCoreOptions += readonly onActivity?: (event: ActivityEvent) => void`,
   wired next to the existing onEvent push (index.ts:334-342), same
   try/catch + logger pattern.
2. `VibeAgent += readonly invocationId: string` (randomUUID per instance).
3. Re-export `export { SecretRedactor, DEFAULT_REDACTION_PATTERNS, REDACTED }
   from "../logging/index.js";` so the plugin sanitizes without internals.
4. Emitter-side post-terminal drop flag: set on completed/cancelled/failed/
   process_exited, drops all mapper outputs while set; reset at
   prompt_submitted and session_created (compensates the documented d18b70b
   facade gap; store.ts gate stays authoritative and untouched).
5. New `src/vibe/activity.ts`: mapper + layer-1 sanitize (SecretRedactor +
   ANSI/OSC/CSI strip + control-char removal + caps) + ActivityEvent union.
   Imports only core/logging/acp/state types - vibe-imports test stays green.

## 10. TUI panel design (opencode-plugin/src/tui/)

### 10.1 Registration

- `src/tui/index.ts`: `import { Plugin } from "@opencode/plugin/tui"`;
  `export default Plugin.define({ id: "opencode-acp-client.vibe-activity",
  setup(context) {...} })`.
- `context.ui.slot({ append: "session.panel", render: (input) => <Show
  when={input.name === PANEL_NAME}><Panel context={context} panel={input}/>
  </Show> })`, `PANEL_NAME = "opencode-acp-client.vibe-activity"`. Elements
  are created only inside render/setup (never at module scope).
- Every registration (slot, keymap layer, rpc subscription) is individually
  try/catch'd; failures degrade to a `ui.toast` and never affect the server
  plugin. A broken tui entry is isolated per-plugin (section 2.8).

### 10.2 Panel content

- Header: short invocationId, status badge (running/cancelling/completed/
  cancelled/failed), OpenCode session id. Selector when >1 invocation
  (per-invocation models; no global singleton merging).
- Sections: status line; activity feed (scrollbox, auto-scroll unless the
  user scrolled up); current activity; plan (entries update in place, no
  duplicates); live assistant output (coalesced chunks); tools + diffs
  (title/kind/status/path, collapsible capped diff); permissions
  (informational list); usage (single deduped indicator); final summary.
- Responsive: use `panel.width`; below ~60 cols render compact one-line rows
  and hide diff previews (narrow fallback). `presentation` is a host hint.
- Scrolling: keymap layer with `target: () => panelRenderable` and up/down/
  page/home/end commands active only while the panel is focused.

### 10.3 Commands, auto-open, close semantics - LOCKED

- `context.keymap.layer(() => ({ mode: "global", commands: [{
  id: "opencode-acp-client.vibe-activity.toggle",
  title: "Toggle Vibe activity panel", group: "Vibe",
  slash: { name: "vibe-activity" }, palette: true,
  bind: options.keybind ?? "ctrl+shift+v",
  run() { toggle ui.panel.open(PANEL_NAME) / ui.panel.close() }
}] }))`. `/vibe` untouched.
- Conflict handling: duplicate binds never throw (priority layer wins per
  key); assert headlessly via `keymap.commands()` / `keymap.shortcuts(id)` /
  `keymap.active()`; the slash + palette + `dispatch(id)` path is the
  guaranteed fallback. `ctrl+shift+v` is free in the stock 2.4.1 binary.
- Auto-open (default on; `options.autoOpen === false` disables): on an
  `invocation_started` activity event whose `opencodeSessionID` equals
  `ui.router.current()`'s session (type "session"), call
  `ui.panel.open(PANEL_NAME)` ONCE per invocation (tracked set; never
  re-open, never `focus()`). `ui.panel.open` returns false during setup and
  on the home route, so auto-open runs from the event handler, not setup.
- Close: panel close calls ONLY `input.close()` - purely client-side release;
  no RPC, no AbortSignal, never cancels Vibe; a test asserts no cancel-path
  code runs on close.

## 11. Security model

- Two-layer sanitization (defense in depth): layer 1 in the core mapper
  (src/vibe/activity.ts, before onActivity) and layer 2 at store append
  (src/activity/sanitize.ts) apply SecretRedactor (DEFAULT_REDACTION_PATTERNS:
  Bearer/Authorization headers, key=value secrets, sk- keys, 32+ hex blobs,
  sensitive env values) + ANSI/OSC/CSI strip + control-char removal +
  per-field caps + surrogate-safe truncation to EVERY string payload. The
  store never holds unsanitized payloads; even a core regression cannot put
  unsanitized content on the wire.
- GLOBAL thought exclusion (section 9.2/9.3): no `agent_thought_chunk` text
  in any event, log, RPC payload or disk write, including the progress.ts
  status line. Schema-enforceable (section 5); no bypass.
- BROADCAST HONESTY (no overclaim): rpc.* events are delivered to EVERY
  client connected to the same serve instance; there is no per-session/
  per-location scoping in 2.4.1, and `?location=` on method calls is routing,
  not authorization. `invocationId`/`opencodeSessionID` tags are RENDER
  FILTERS, not access control. Safety therefore rests on CONTENT: events
  contain no thought text, no credentials (redaction), capped payloads only.
  This is stated plainly in architecture docs and the w9 SECURITY.md append;
  the panel never claims tags hide events from other clients.
- No credentials: the plugin never reads credential stores (no ~/.vibe,
  .env, keyrings; MISTRAL_API_KEY never read); child env allowlist unchanged.
- Nothing activity-related to disk: no `storage.store`, no fs writes in
  src/activity/** or src/tui/**, no transcripts; `storage.memory` only for
  pure UI state; logs via src/logging (redacted).
- TUI-side guarantees (grep-enforced, tests/unit/tui/grep.test.ts): src/tui/**
  never imports `opencode-acp-client`, `child_process`/spawn/exec*, net/http,
  never calls `listen()`; no thought-content field names outside
  src/vibe/activity.ts; no `storage.store`/`writeFile*` in src/activity/** or
  src/tui/**; no MISTRAL_API_KEY/.vibe/keyring patterns in plugin src.
- DoS bounds: ring 200/invocation, 15 min completed retention (unref'd
  sweeper), max 50 invocations, 32 MiB total byte budget, self-capped payloads
  (no host limit exists), publisher throttle (section 8).
- F2 restated, never weakened: Vibe 3.1.2 local builtin tools run under OS
  permissions, NOT sandboxed by the ACP jail; the panel is display-only and
  grants nothing; approval stays in the existing permission bridge
  (save: [] on every assert; panel shows permissions as informational only).
- Root eslint lints opencode-plugin/** incl. src/tui/** (mandate rules);
  audit:mandate SCAN_DIRS excludes opencode-plugin/, so the plugin enforces
  the same rules with its own suite + grep tests.

## 12. Test plan (summary; full matrix in research/security-testing.md section 2)

- Root unit (w3): `tests/unit/vibe-activity-{mapping,thought,sanitize,
  lifecycle}.test.ts`; `tests/integration/vibe-activity.test.ts` (fake-agent:
  stream / cancel+late-updates / permission / conn-loss drive createVibeAgent
  with onActivity); `tests/unit/vibe-imports.test.ts` + `vibe-facade.test.ts`
  stay green.
- Plugin unit (w4-w6): `tests/unit/{rpc,store,sanitize,publisher}.test.ts`
  (w4, with tests/helpers manual timers + fake registration),
  `tests/unit/{index,execute,progress,session-wiring,execute-activity}.test.ts`
  (w5; progress.test.ts asserts the neutral Reasoning case),
  `tests/unit/tui/{client,panel,grep}.test.ts(x)` (w6, mocked Context).
- RPC integration over serve (w7): `tests/integration/rpc-serve-activity.test.ts`
  - register/publish/subscribe via `client.rpc(DEF).events.on` AND
  `data.on("rpc.<id>.activity")`, snapshot/getEventsAfter/listInvocations/
  getLatestState/handshake, race dedupe, pre-subscribe loss covered by
  replay, disconnect mid-emit (server must not throw), dispose/unload,
  multi-session broadcast (assert delivery, documented honestly), broken-tui-
  entry isolation (throwaway package copy whose `./tui` throws; assert server
  entry loads and `ctx.tool.list()` shows exactly delegate_to_mistral_vibe).
- Loading (w7): `tests/integration/loading-activity.test.ts` per the section
  2.6 recipe: dual server+TUI load, pty markers, slash asserted via
  keymap.commands(), panel claim, exact tool id, global config md5 unchanged.
- E2E (w8): fake-agent scenario `activity` (14-step wire spec with
  THOUGHT_MARKER and sk- canary, research/security-testing.md section 3) +
  `tests/integration/e2e-activity.test.ts` driving the real execute path:
  full normalized sequence, thought marker absent everywhere, canary
  redacted, plan in place, diffs capped, usage deduped, permission
  informational, cancel -> cancelling -> cancelled with late updates dropped,
  two concurrent invocations isolated, mid-invocation reload recovery.
- All tests non-billable (fake-agent only; never `opencode run --prompt`),
  env-isolated, temp dirs, no orphans, 30 s timeouts (bounded override only in
  boot/loading files). DoD(20): the single live smoke test is manual, warned,
  documented - never automated.

## 13. Docs plan (w9)

New `docs/vibe-live-activity.md` (feature, panel layout, `/vibe-activity` +
`ctrl+shift+v` + `options.keybind`, `options.autoOpen`, event model, bounds,
security notes incl. GLOBAL no-thought-content guarantee, broadcast honesty,
F2, manual live smoke test); updates to README.md, docs/opencode-plugin.md,
docs/architecture.md, AGENTS.md; append-only section in SECURITY.md. Supported
version: opencode v2.4.1 V2 API only. The TUI never spawns Vibe; panel close
never cancels. w9 never writes under docs/plan/** or docs/review/**.

## 14. Revision 2 change log (rev 1 -> rev 2)

1. Package layout CORRECTED: TUI entry via `exports["./tui"]` (subpath
   resolution), NOT a top-level `"tui"` field; NO `"rpc"` field (rev 1
   section 2.1/2.3 probes 1 and decisions item 1 replaced; evidence
   research/tui-api.md (a), research/rpc.md (a)).
2. JSX build verdict: tsc `react-jsx` + `jsxImportSource "@opentui/solid"`
   LOADS AND RENDERS (probe 3 closed; source .tsx fallback also proven);
   `jsx()` at module scope throws - banned.
3. session.panel semantics locked from live probes: open() false during
   setup/home route; multiple claimants share PanelInput; close()=release,
   never cancels; presentation host-decided (fullscreen observed at 120
   cols); width host-allocated (80).
4. Keymap: slash asserted headlessly via keymap.commands(); duplicate binds
   do not throw, priority wins per key; fallback slash+palette+dispatch(id).
5. storage.store is durable to disk - never used for activity;
   storage.memory for ephemeral UI state only.
6. Non-billable TUI verification recipe locked (section 2.6) for w7;
   failure isolation proven (throwing tui entry -> WARN stage=read/setup,
   server entry + tool unaffected) -> w7 AC added.
7. RPC: no package field; `as const satisfies Rpc.PortableDefinition` with
   type-only import typechecks on both entries with zero runtime SDK imports;
   events lost before subscribe -> snapshot/replay mandatory; broadcast to
   all clients, no scoping - tags are render filters, documented honestly;
   dispose() does not stop a retained registration's emit -> cleanup stops
   emitting itself; no host payload limits -> self-caps; host validates
   input/output/emit (emit rejections caught).
8. ActivityEvent union locked (25 types, base {invocationId, at,
   sessionId?}; wire adds opencodeSessionID + seq); JSON schema with caps and
   schema-enforceable reasoning_activity.
9. Store bounds locked incl. 32 MiB total byte budget (the rev-1 open number).
10. DoD(16) adjudicated GLOBAL: progress.ts:117-120 replaced with a neutral
    "Reasoning" indicator (w5, progress.test.ts updated); core mapper discards
    thought text; enforcement = mapper + schema + grep + e2e canary.
11. Types-only devDeps (solid-js, @opentui/solid, @opentui/core) approved as
    devDependencies only; this plan is the approval record.
12. Doc-write boundary reworded: plan artifacts may be written ONLY inside
    docs/plan/20261125-vibe-live-activity/ (w1/w2/w10); implementation and doc
    tasks never write under docs/plan/** (outside this dir) or docs/review/**.
