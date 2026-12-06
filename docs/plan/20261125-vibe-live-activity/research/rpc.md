# W1 research: opencode RPC mechanics (ctx.rpc.register / client.rpc) - answers (a)-(g)

Task `w1-rpc`, plan `20261125-vibe-live-activity`. Read-only research; the only repo
files written are under `docs/plan/20261125-vibe-live-activity/research/` (this file plus
`rpc-probes.jsonl`, the merged raw probe log, 110 lines, `run` field tags each line
`v2.4.1-20261125` or `v2.4.5-20261205`).

Evidence base:

- Typings (SDK in `opencode-plugin/node_modules`, all `@opencode/*@2.4.1`):
  `@opencode/plugin/dist/promise/plugin.d.ts` (Context.rpc at line 52),
  `@opencode/plugin/dist/promise/rpc.d.ts` (RpcDomain/RpcRegistration/RpcHandlers,
  RpcCallContext lines 5-22), `@opencode/plugin/dist/promise/registration.d.ts`
  (Registration.dispose line 2), `@opencode/plugin/dist/host.d.ts` (Entrypoints
  lines 6-16), `@opencode/plugin/dist/promise/index.d.ts:16` (root re-exports `Rpc`),
  `@opencode/schema/dist/rpc.d.ts` (Definition/PortableDefinition/define/ErrorFactory/
  SystemError/EventPayload lines 7-111), `@opencode/schema/dist/tool.d.ts:52`
  (ValueSchema), `@opencode/schema/dist/location.d.ts` (Location.Ref),
  `@opencode/client/dist/promise/client.d.ts:367-371` (client.rpc + event union
  incl. `` `rpc.${string}` ``), `@opencode/client/dist/promise/rpc.d.ts`
  (RpcClient/RpcApi/RpcCallOptions), `@opencode/client/dist/shared-events.d.ts:6-11`
  (SubscribeOptions = {types?, signal?, onActivity?} only), client runtime
  `dist/chunks/shared-events-p88pr19t.js` (makeRpc2: method call + client-side type
  filter of the shared event stream) and `dist/chunks/shared-events-2bkgs6c9.js:1463`
  (HTTP path `/api/rpc/${rpcID}/${method}`).
- Binary: `/home/vlad/.opencode/bin/opencode`. VERSION DRIFT: on 2026-11-25 it was
  `opencode v2.4.1` (all `v2.4.1-20261125` probe lines, `via:"server:2.4.1"`); on
  2026-12-05 the same path is `opencode v2.4.5` (`server.info` => 2.4.5). Every behavior
  below was identical on both versions (same routes, same error taxonomy). Typings
  cited are the 2.4.1 SDK pinned in `opencode-plugin/node_modules`.
- Live probes: throwaway packages `/tmp/opencode/rpc/pkgs/{pkg-on,pkg-off,pkg-path}`
  plus (from the earlier 2.4.1 run) `{rpc-main,rpc-true,rpc-entry}`, config
  `/tmp/opencode/rpc/cfg/opencode.json`, cwd `/tmp/opencode/rpc/proj` (a project-level
  `/tmp/opencode/rpc/proj/opencode.json` also merges and loads the old pkgs alongside).
  Full env isolation on every invocation: `OPENCODE_CONFIG_DIR=/tmp/opencode/rpc/cfg
  OPENCODE_DB=/tmp/opencode/rpc/db/opencode.db XDG_DATA_HOME=/tmp/opencode/rpc/data
  XDG_CACHE_HOME=/tmp/opencode/rpc/cache XDG_STATE_HOME=/tmp/opencode/rpc/state
  OPENCODE_SERVER_PASSWORD=probe-pw-123 PROBE_LOG=...`. Server:
  `opencode serve --port 4097 --hostname 127.0.0.1` (raw curl gets 401; the driver uses
  `Authorization: Basic base64("opencode:"+password)`, the same scheme the SDK uses,
  `shared-events-2ny4vxct.js:34,79`). Driver: `node /tmp/opencode/rpc/driver.mjs` with
  `@opencode/client` imported from `opencode-plugin/node_modules` (needs a
  `Promise.withResolvers` polyfill on Node 20). No `opencode run --prompt` anywhere; no
  billable call.
- User config untouched by these probes: `/home/vlad/.config/opencode/opencode.json`
  md5 `3ae2fdac8b039abcb1087065e0922431`, mtime 2026-12-03 23:25 (the `7a8b...` md5 in
  the plan snapshot predates a 2026-12-03 user-side change, not this task). Repo
  `git status` clean except the untracked `docs/plan/` dirs (HEAD moved dfd9316 ->
  2d2080c by another session; nothing under it was modified here).

## (a) Does ctx.rpc.register require a top-level package.json "rpc" field? - VERDICT: NO

- Typings: `Entrypoints { server?, tui?, rpc?, gui? }` (`host.d.ts:6-16`). The binary
  resolver (`return{server:t(["server",""]),tui:t(["tui"]),rpc:t(["rpc"]),gui:[...]}`)
  resolves the rpc ENTRYPOINT from the `exports["./rpc"]` subpath or a root `rpc.*`
  file - exactly like `tui` - NOT from the field value. The top-level field only feeds
  the feature flag: binary `features:{...b?{server:!0}:{},...h.tui?{tui:!0}:{},...
  b&&h.rpc?{rpc:!0}:{},...}` (h = raw package.json; contrast `gui`, whose field IS a
  file: `gui:h.gui?{file:h.gui,...}`).
- Live matrix (all config-declared, server runtime, `ctx.rpc` present with keys
  `["register"]` in every case):

  | package.json shape | register result |
  |---|---|
  | no `rpc` field, `exports:{".":"./server.js"}` (pkg-off; 2.4.1: rpc-main) | `registered` OK |
  | `"rpc": true` (pkg-on; 2.4.1: rpc-true) | `registered` OK |
  | `"rpc": "./rpc-entry.js"`, no `./rpc` export (pkg-path) | `registered` OK, and `rpc-entry-loaded` count = 0 -> the string value is NOT used as an entrypoint |
  | `"rpc": "./rpc-entry.js"` + `exports["./rpc"]` (2.4.1: rpc-entry) | server entry registered OK; the `./rpc` entrypoint did not log a load in serve role |

- RECOMMENDED field value: `"rpc": true` if you declare it at all (boolean feature flag
  only). Do NOT use a path string expecting entrypoint resolution - proven ignored.
  `ctx.rpc.register` works with or without the field on a server entry in 2.4.1 and
  2.4.5.

## (b) Rpc.define shapes, error factory, output validation - VERDICT

- Accepted definition shape (`@opencode/schema/dist/rpc.d.ts`): `define<const D extends
  Definition>(d): D` (line 49). `Definition` lines 36-42: `{ id: string; methods:
  Readonly<Record<string, Method>> & { events?: never }; events:
  Readonly<Record<string, EventDefinition>> }`. `Method` lines 10-14: `{ input:
  ValueSchema; output: ValueSchema; errors?: ErrorMap }`. For the PORTABLE (cross-entry)
  form, `PortableMethod` lines 16-22: input/output are `StandardSchemaV1 |
  JsonSchema.JsonSchema`, `errors` values are portable schemas and error KEYS must not
  match `` `rpc.${string}` `` (reserved for system errors). Event schemas lines 24-35:
  must be `JsonSchema & { type: "object" }` or a `StandardSchemaV1` - i.e. plain JSON
  Schema with a literal `type: "object"` is accepted.
- Plain JSON-Schema method input/output/event schema typecheck and run (proven live).
  Type-level caveat: for a plain `JsonSchema`, `Rpc.Input`/`Rpc.Output` infer as
  `unknown` (lines 50-52: only `Schema.Top` and `StandardSchemaV1` infer) - handlers
  and event handlers receive `unknown` and must narrow manually; typed inference
  requires a StandardSchemaV1 (e.g. zod) or effect Schema.
- Error factory: server handler context is `RpcCallContext<M> { signal: AbortSignal;
  error: Rpc.ErrorFactory<M> }` (`promise/rpc.d.ts:5-8`); `context.error(name, message,
  data?)` builds a typed `HandlerError` (schema lines 93-98). Live: `fail` returned
  `context.error("probe.denied", "denied by probe", { code: 7 })` and the client got
  `{"type":"probe.denied","message":"denied by probe","data":{"code":7}}`.
- System errors (schema line 74): `rpc.unavailable | rpc.method_not_found |
  rpc.invalid_input | rpc.invalid_output | rpc.internal`. Live: bad input ->
  `rpc.invalid_input "Expected number at [\"n\"]"`; handler returning a schema-violating
  value -> `rpc.invalid_output "Missing key at [\"ok\"]"`; handler throwing ->
  `rpc.internal "RPC call failed"`; unknown method -> `rpc.method_not_found "Unknown RPC
  method: probe.rpc.main.nope"`; unknown rpcID -> `rpc.unavailable "RPC is unavailable:
  probe.rpc.missing"`. So the HOST validates method input and handler output against
  the schemas at runtime, and `events.emit` also validates its payload (emit with
  `seq` as string rejected server-side: `SchemaError(Expected number at ["seq"])`).
- Handler-output nuance: outputs are validated strictly against the JSON schema -
  returning `ctx.location` under `output: {type:"object"}` failed with
  `rpc.invalid_output "Expected JSON value at [\"location\"][\"workspaceID\"]"` because
  `Location.Info` carries branded fields; serialize to a plain object (e.g.
  `{ directory }`) before returning.

## (c) registration.events.emit delivery; pre-subscription loss - VERDICT

- Server: `RpcRegistration<D> { events: { emit: (...args: Rpc.EventInput<D>) =>
  Promise<void> } }` (`promise/rpc.d.ts:12-16`); emitted event type is
  `` `rpc.${id}.${name}` `` and the payload carries `location: Location.Ref`
  (schema lines 104-108).
- Client: `client.rpc(def).events.on(name, handler, {signal?}) -> unsubscribe fn` and
  `events.subscribe(name, {signal?}) -> AsyncIterable` (`client promise/rpc.d.ts:14-17`).
  Implementation (client `chunks/shared-events-p88pr19t.js`): BOTH are a client-side
  filter over the SHARED `/api/event` SSE stream - `published.type === rpc.<id>.<name>`.
  The raw `client.event.subscribe()` also sees `rpc.*` events (event union includes
  `` `rpc.${string}` ``, `client.d.ts:371`); `types` option filters server-side by type
  only (`shared-events.d.ts:6-11`).
- Live round trip (2.4.5 run): `emitOnce` before subscribing (seq 1) -> after 800 ms
  `seenOn: 0, seenSub: 0` => LOST. After `events.on("tick")` + `events.subscribe("tick")`
  + raw `event.subscribe()` were attached, `emitOnce` (seq 2) -> `events.on` got
  `{"type":"rpc.probe.rpc.on.tick","data":{"seq":2,...},"keys":["id","created","type",
  "location","data"],"location":{"directory":"/tmp/opencode/rpc/proj"}}`, the
  subscribe-iterator got `{type, seq:2}`, and the raw stream saw both
  `rpc.probe.rpc.on.tick` and `rpc.probe.rpc.main.tick` with their location tags.
  Same on 2.4.1 (`delayed-subscriber-after-early-emit viaOn:0 viaRaw:0`; `broadcast`
  clientA/clientB/clientC all received the live emit).
- VERDICT: events emitted before a client subscribes are LOST (no replay/snapshot
  server-side) -> snapshot/replay on top of `rpc.*` events is MANDATORY (plan risk
  decision confirmed). Delivery after subscription works over `serve` via
  `events.on`, `events.subscribe`, and raw `event.subscribe`.

## (d) client.rpc(def).method(input) call path, signal, error propagation - VERDICT

- Path: per-method fn calls `raw.rpc.call({ rpcID, method, input, location:
  options?.location }, { signal: options?.signal, headers })` -> HTTP
  `POST /api/rpc/:rpcID/:method` (binary route; client chunk
  `shared-events-2bkgs6c9.js:1463`), returns `result.output`; `RpcError`s are
  re-thrown to the caller as `{ type, message, data? }` (client chunk
  `shared-events-p88pr19t.js:43-59`). Raw form: `client.rpc.call({rpcID, method, input?,
  location?})` (`client.d.ts:367-369`). Options type `RpcCallOptions { location?:
  { directory? }, signal?, headers?, onActivity? }` (`client promise/rpc.d.ts:7-9` +
  generated RequestOptions).
- Live: `ping({n:41})` -> `{pong:42, via:"server:2.4.5"}` (2.4.1: `server:2.4.1`);
  `echo` round-trips; aborting via `AbortSignal.abort()` ->
  `ClientError: Transport: This operation was aborted` on the client (server-side
  handler context exposes the same abort via `RpcCallContext.signal`).
- Auth for an external driver: `Authorization: Basic base64("opencode:" + password)`
  where password comes from `OPENCODE_SERVER_PASSWORD` or the `service.json` written
  under the isolated state/config dir (raw curl without it gets 401).

## (e) disconnect mid-emit, dispose(), multi-session broadcast, LOCATION SCOPING - VERDICT

- Disconnect mid-emit: subscriber aborted after receiving 3 of a 10-event burst
  (`receivedBeforeAbort: 3`); server logged `emit-burst count:10 errors:[]` =>
  `events.emit` does NOT throw server-side when a subscriber disconnects mid-burst.
- `registration.dispose()` (`Registration.dispose`, `promise/registration.d.ts:2`):
  after `disposeSelf`, method calls fail with `rpc.unavailable` (`ping-after-dispose`,
  `emit-after-dispose` both `rpc.unavailable: probe.rpc.on`). Nuance observed on 2.4.1:
  a server-side `reg.events.emit` on the disposed handle STILL published
  (`auto-emit-ok seq 500005/500006` after `disposed`, and a subscriber received it) -
  dispose revokes method dispatch, not the type-tagged event emission of the old
  handle (client filtering is by type string only).
- Broadcast: two separate clients (`events.on` on each) both received the same emit
  (`broadcast client1:2 client2:1`, both include seq 3). Multi-client broadcast
  confirmed.
- LOCATION SCOPING - definitive answer: NO per-session/per-location scoping of EVENT
  DELIVERY in 2.4.1/2.4.5. (1) Server `RpcDomain` is `RpcApi<Pick<RpcCallOptions,
  "signal"> & { location?: never; headers?: never }>` (`promise/rpc.d.ts:17-20`) -
  `register` cannot be scoped, and `emit` takes only `(name, data)`. (2) Every emit is
  published to the single global event bus of the serve instance; each rpc event
  carries `location` of the EMITTING plugin instance as a payload tag (schema lines
  104-108). (3) Client subscribe options are `{ types?, signal?, onActivity? }` only
  (`shared-events.d.ts:6-11`) - no location filter; `events.on/subscribe` filter by
  the type string client-side. Proven live: the raw stream subscriber received
  `rpc.*` events tagged `location:{directory:"/tmp/opencode/rpc/proj"}` while a second
  location (`proj2`) had been lazily loaded with its own plugin instances and
  registrations. (4) METHOD DISPATCH, by contrast, IS location-routed:
  `RpcCallOptions.location.directory` routes the call to that directory's plugin
  instance - calling with `location:{directory:"/tmp/opencode/rpc/proj2"}` returned
  `rpc.unavailable` until proj2 was lazily loaded (its own `setup`/`registered` lines
  appear right after), and a nonexistent directory returns `LocationNotFoundError`.
  CONCLUSION for the Critic note: the `location`/tag fields on rpc events are
  RENDERING FILTERS, NOT ACCESS CONTROL. All rpc events are broadcast to every client
  connected to the same `opencode serve` instance; any client can `event.subscribe`
  (or `rpc(def).events.on`) and read every `rpc.<id>.<event>`. There is no server-side
  scoping to defeat or rely on in 2.4.1.

## (f) payload size limits - VERDICT: none observed up to 64 MB

- Live: method call with a 64 MB string input echoed back intact (`bigEcho-64MB
  len:67108864`; also 1 MB and 8 MB OK); 5 MB event emitted OK server-side
  (`big-emit bytes:5242880 ok:true`; on 2.4.1 a 1 MB event was received by a subscriber,
  `big-event-received lens:[1048576]`). No 413/limit error on `/api/rpc/:rpcID/:method`
  or the `/api/event` SSE stream up to those sizes. Practical guidance: no protocol
  cap to design around, but keep rpc event payloads small - every event is fanned out
  to every connected client and client-side filtered.

## (g) shared definition that typechecks on BOTH entries without a runtime SDK import - VERDICT: proven

- Pattern (in `/tmp/opencode/rpc/typecheck/src`, node_modules symlinked to
  `opencode-plugin/node_modules`):
  - `rpc-def.ts`: `import type { Rpc } from "@opencode/plugin";` then
    `export const SHARED_RPC_DEF = { id, methods: { ... plain JSON Schema ... errors? },
    events: { ... { schema: { type: "object", ... } } } } as const satisfies
    Rpc.PortableDefinition;` - the ONLY SDK import is type-only.
  - `server-entry.ts`: `import { Plugin } from "@opencode/plugin";` +
    `ctx.rpc.register(SHARED_RPC_DEF, handlers)` (root re-exports `Rpc`,
    `promise/index.d.ts:16`).
  - `tui-entry.ts`: `import { Plugin } from "@opencode/plugin/tui";` +
    `ctx.client.rpc(SHARED_RPC_DEF)` (client domain on TUI context, `tui/context.d.ts:488`).
- Proof: repo typescript (`opencode-plugin/node_modules/.bin/tsc`), strict + NodeNext,
  `--noEmit` over all three files => clean (`TYPECHECK_NOEMIT_OK`); ESM emit also clean,
  and the emitted `rpc-def.js` contains ZERO references to `@opencode/plugin`
  (`grep -c` = 0) - so the TUI entry can import the shared module even though the host
  only rewrites RUNTIME imports (`@opencode/plugin/tui`, `@opentui/solid`, ...;
  tui-api.md (b)). `as const satisfies Rpc.PortableDefinition` preserves the literal
  type so `register`/`client.rpc` still infer per-method/per-event keys; values infer
  as `unknown` for plain JSON Schema (see (b)) and are narrowed locally.

## Gaps / notes

- Binary drifted 2.4.1 -> 2.4.5 between the two probe runs; all RPC behaviors above were
  identical on both. Typings cited are the pinned 2.4.1 SDK; re-check on upgrade.
- `events.emit` on a disposed registration still publishes (observed 2.4.1); treat
  `dispose()` as revoking method dispatch only.
- Pre-subscription and mid-reconnect event loss confirmed; there is no server replay
  for ephemeral `rpc.*` events.
- `/api/plugin` returns `data:[]` for config-declared plugins; proof of loading comes
  from probe logs, not that endpoint.
- Node 20 driver needs `Promise.withResolvers` polyfill for `@opencode/client` event
  iterators.
- Raw probe artifacts: `/tmp/opencode/rpc/{pkgs,driver.mjs,run2.sh,typecheck,logs}`;
  merged log copied to `research/rpc-probes.jsonl`.
