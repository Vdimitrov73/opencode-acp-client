# ACP v1 Protocol + Official TypeScript SDK - Research Report (T02)

- Read/researched on: 2026-11-23 (exploration_mode: deep)
- Spec: https://agentclientprotocol.com/protocol/v1/ (Mintlify site; the site publishes no per-page revision date, so the revision anchor is: v1 = stable spec tree under `/protocol/v1/`, v2 = `/protocol/v2/` marked Preview per announcement "ACP v2 is available in Preview"; the v1 JSON schema is pinned inside the SDK at `schema/v1/schema.json`)
- SDK source: https://github.com/agentclientprotocol/typescript-sdk cloned at commit `127bd0dccccb69da61e76fc82b0b3f663a5dfa54` (2026-11-23T11:05:10Z), package.json version 2.9.1
- npm registry verification: `@agentclientprotocol/sdk` dist-tag `latest` = **2.9.1**, published **2026-11-21T14:43:12.052Z** (registry `time` map; doc `_rev` 73-..., `modified` 2026-11-21T14:43:12.658Z), gitHead `ab16fb07b4e7e5dd8e55633b42930857223c4cd0`, tarball sha512 `8iJdxGa3SunLfzqLLb3RfQFmr4hnmWeaYeAK6MbkJiXJbrRlMRgKsVnDl/7Hu48yu/30gAlytNDzh5W77rv5SA==`. The published tarball `dist/v1/stable/` was downloaded and inspected: it exports `client()`, `ndJsonStream`, `methods`, `PROTOCOL_VERSION` (see section 3).

## 1. Spec v1 summary (agentclientprotocol.com/protocol/v1)

### 1.1 Communication model (overview.md, transports.md)
- JSON-RPC 2.0 only. Two message kinds: methods (request/response) and notifications (one-way, never answered).
- v1 defines exactly one transport: **stdio**. Client launches the agent as a subprocess; agent reads JSON-RPC from stdin, writes to stdout; messages are newline-delimited UTF-8 ND-JSON, MUST NOT contain embedded newlines; agent may log to stderr; nothing but valid ACP messages on stdout. (Streamable HTTP is an RFD, not in v1.)
- JSON-RPC batches are NOT used; the SDK answers a received array with a single `-32600` response with `id: null` (src/v1/stable/acp.ts comment).
- Conventions: object keys camelCase, discriminator string values snake_case. All file paths absolute; line numbers 1-based.
- Extensibility (extensibility.md): `_meta` objects for custom data; custom methods MUST be prefixed `_`; custom capabilities advertised in capability `_meta` with reverse-DNS keys; implementations MUST NOT add root fields to spec types; unknown notification methods SHOULD be ignored; unknown requests SHOULD get `-32601`.

### 1.2 Initialization (initialization.md)
- Client -> Agent `initialize` with `protocolVersion` (single integer MAJOR version; **v1 = 1**, v2 draft = 2), `clientCapabilities`, optional `clientInfo` {name (req), version (req), title}.
- Client capabilities: `auth.terminal` (bool), `fs.readTextFile` / `fs.writeTextFile` (bool), `terminal` (bool), `elicitation` {form?, url?} (note: unlike MCP, `{}` advertises NO modes; each mode must be explicitly non-null), `plan` ({} = supports plan_update/plan_removed), `session.configOptions.boolean`, `session.compaction`, `session.notices`, `subagents`.
- Agent responds with chosen `protocolVersion`, `agentCapabilities` (`loadSession`, `promptCapabilities` {image, audio, embeddedContext} - baseline MUST support text + resource_link, `mcpCapabilities` {http, sse}, `auth.logout`, `sessionCapabilities` {list, delete, resume, close, additionalDirectories, systemPrompt}), `agentInfo`, `authMethods`.
- Negotiation: request MUST carry the client's latest supported version; agent MUST echo it if supported, else respond with its latest; if the client cannot support the agent's version it SHOULD close the connection and inform the user. Omitted capabilities = UNSUPPORTED; new capabilities are non-breaking.

### 1.3 Session setup (session-setup.md, session-list.md, session-delete.md)
- `session/new` {cwd (absolute, req), mcpServers[], additionalDirectories?, systemPrompt?} -> {sessionId, modes?, configOptions?, _meta?}. May fail `auth_required` (-32000).
- `session/load` {sessionId, cwd, mcpServers, ...} (requires `loadSession: true`); agent replays full history via `session/update` before responding.
- `session/resume` {sessionId, cwd, mcpServers, ...} (requires `agentCapabilities.sessionCapabilities.resume`); NO replay.
- `session/close` {sessionId} (requires `sessionCapabilities.close`); cancels ongoing work, frees resources, idempotent; clients SHOULD treat `-32002` as success.
- `session/list` {cwd?, cursor?} (requires `sessionCapabilities.list`) -> {sessions: SessionInfo[], nextCursor?}; cursor is opaque.
- `session/delete` {sessionId} (requires `sessionCapabilities.delete`); idempotent; `-32002` SHOULD be treated as success.
- MCP servers: stdio MUST be supported by agents; http/sse gated by `mcpCapabilities`.

### 1.4 Prompt turn (prompt-turn.md)
- `session/prompt` {sessionId, prompt: ContentBlock[]} -> agent streams `session/update` notifications -> final response {stopReason}.
- StopReason: `end_turn`, `max_tokens`, `max_turn_requests`, `refusal`, `cancelled`.
- `session/cancel` notification {sessionId}: client SHOULD mark non-finished tool calls cancelled and MUST answer all pending `session/request_permission` with outcome `cancelled`; agent MUST eventually respond to the prompt with stopReason `cancelled` (agents MUST catch abort exceptions and not return them as errors).
- ContentBlock (content.md): `text`, `image` (cap `image`), `audio` (cap `audio`), `resource` (cap `embeddedContext`), `resource_link` (baseline). ACP ContentBlock is a superset of MCP 2025-06-18 ContentBlock; adds optional `uri` on image.

### 1.5 session/update catalog (prompt-turn.md table; schema SessionUpdate) - 19 variants
`user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk` (ContentChunk {content, messageId?, _meta?}), `tool_call`, `tool_call_update`, `plan`, `plan_update`, `plan_removed`, `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, `usage_update` {used, size, cost?}, `notice` {severity, title, description?} (cap session.notices), `compaction_update` / `compaction_summary_chunk` (cap session.compaction), `subagent_update`, `session_message`, `session_message_chunk` (cap subagents). Note: "diff" is NOT an update variant; it is a `ToolCallContent` item type (`{type:"diff", path, oldText, newText}`) inside tool_call/tool_call_update.

### 1.6 Tool calls + permissions (tool-calls.md)
- `tool_call` {toolCallId, title, name?, kind, status?, content?, locations?, rawInput?, rawOutput?}. Kinds: read, edit, delete, move, search, execute, think, fetch, switch_mode, other. Statuses: pending, in_progress, completed, failed. Locations: {path, line?} (1-based). ToolCallContent: `content` (ContentBlock), `diff`, `terminal` {terminalId}, `session` {sessionId} (cap subagents).
- `tool_call_update`: all fields except toolCallId optional; content replaces whole array; name can be set but not cleared.
- `session/request_permission` {sessionId, toolCall, options[]} -> {outcome: {outcome:"selected", optionId} | {outcome:"cancelled"}}. Option kinds: allow_once, allow_always, reject_once, reject_always. Permission requests are advisory; the client performs fs/terminal ops itself.

### 1.7 File system (file-system.md) - agent->client requests, gated by clientCapabilities.fs
- `fs/read_text_file` {sessionId, path, line?, limit?} -> {content}.
- `fs/write_text_file` {sessionId, path, content} -> {} (client MUST create file if missing).
- Security: client checks paths against the session root set (cwd + additionalDirectories) at time of use; ask user before writes to execution/approval-controlling files.

### 1.8 Terminals (terminals.md) - gated by clientCapabilities.terminal: true
- `terminal/create` {sessionId, command, args?, env?, cwd?, outputByteLimit?} -> {terminalId} immediately.
- `terminal/output` {sessionId, terminalId} -> {output, truncated, exitStatus?{exitCode, signal}}.
- `terminal/wait_for_exit` -> {exitCode?, signal?} once exited.
- `terminal/kill` {sessionId, terminalId} (terminal stays valid); `terminal/release` kills if running and invalidates the id (agent MUST release).
- Security: require cwd inside root set; apply own policy to command/args/env; neutralize terminal control sequences when displaying output.

### 1.9 Elicitation (elicitation.md) - gated by clientCapabilities.elicitation {form?, url?}
- `elicitation/create` {sessionId (+toolCallId?) | requestId, mode: "form"|"url", message, requestedSchema? (form) | elicitationId+url (url)} -> outcome `accept` {content?} | `decline` | `cancel`. Form mode MUST NOT be used for secrets; URL mode for OAuth-like flows; unadvertised mode -> -32602.
- `elicitation/complete` notification (agent -> client) with the original `elicitationId`; clients MUST ignore unknown/completed IDs.

### 1.10 Errors + cancellation (error.md, cancellation.md)
- Codes: -32700 parse, -32600 invalid request (incl. non-initialize before init, and batches), -32601 method not found, -32602 invalid params, -32603 internal, -32800 request cancelled, -32000 auth required, -32002 resource not found (data.sessionId). Unrecognized codes = generic failure. Clients SHOULD answer -32002 for missing files / unknown terminals. Unknown session on session-scoped requests -> -32002.
- `$/cancel_request` notification {id}: receiver MAY cancel and MUST answer the original request with a normal result or -32800.

### 1.11 Modes vs config options (session-modes.md, session-config-options.md)
- `session/set_mode` {sessionId, modeId}; agent may send `current_mode_update`. Modes API is deprecated in favor of `configOptions` (will be removed in a future version); prefer config options; `session/set_config_option` {sessionId, configId, value} -> full configOptions list; agent may send `config_option_update` with full state. Unknown option `type` SHOULD be ignored by clients; unknown `category` handled gracefully.

### 1.12 Security (security.md)
- Agent process is not sandboxed by ACP; all agent-authored strings/URIs/paths untrusted; sanitize Markdown/HTML, neutralize terminal escape sequences, no auto-opening links, fs/terminal ops are client-executed so client enforces root set and permission policy.

## 2. Official TS SDK - layout and modern API (from source, v2.9.1)

- package.json: name `@agentclientprotocol/sdk`, version 2.9.1, `"type": "module"`, `sideEffects: false`, main/types `dist/v1/stable/acp.{js,d.ts}`, license Apache-2.0. peerDependencies: `zod: ^3.25.76 || ^4.0.0` (REQUIRED - must install), `@modelcontextprotocol/server: ^2.4.0` (optional, only for the mcp-server export). **No `engines` field** (publisher built with Node 26; web streams used by the API are global since Node 18, so Node >= 20 is fine).
- exports map (verified identical in repo package.json, npm metadata, and published tarball):
  - `.` -> `dist/v1/stable/acp.js` (STABLE v1; this is what `import * as acp from "@agentclientprotocol/sdk"` gives)
  - `./unstable` -> v1 unstable (extra updates like prompt_suggestions_update, cursor_update)
  - `./experimental/v2` and `./experimental/v2/unstable` -> v2 draft (PROTOCOL_VERSION = 2 in src/v2)
  - `./experimental/node` -> node-adapter (createNodeHttpHandler, createNodeWebSocketUpgradeHandler - server-side helpers, not needed for stdio client)
  - `./experimental/http-client`, `./experimental/ws-client`, `./experimental/server`, `./experimental/mcp-http`, `./experimental/mcp-server`, `./experimental/nes`
  - `./schema/v1/schema.json`, `./schema/v1/schema.unstable.json`, `./schema/v2/schema.json`, `./schema/v2/schema.unstable.json`
- src layout: `core/` (jsonrpc.ts - connection/dispatch, stream.ts - ND-JSON, line-buffer.ts, schema-deserialize.ts, stream-limits.ts, app-handlers.ts), `transports/` (connection.ts, protocol.ts, node-adapter.ts, http-stream/sse/ws/server...), `v1/{acp.ts, bindings.ts, methods.ts, schema/{index,types.gen,zod.gen,guards.gen}, stable/, unstable/}`, `v2/...`, `examples/` (client.ts, agent.ts, dual-version-*, http/ws/mcp examples), `mcp/`, `nes/`.
- Root v1-stable exports (src/v1/stable/acp.ts): `export * from "./bindings.js"`, `methods`, all schema types, `AGENT_METHODS`, `CLIENT_METHODS`, `PROTOCOL_METHODS`, `PROTOCOL_VERSION` (= 1, src/v1/schema/index.ts:243), `ndJsonStream(output, input, options?) -> Stream`, `RequestError`, `DEFAULT_MAX_MESSAGE_BYTES`/`MessageTooLargeError`, types `Stream`, `NdJsonStreamOptions`, `ParamsParser`, connection types.
- **There is no `StdioClientTransport` class in 2.x.** The old `AgentSideConnection`/`ClientSideConnection` classes were deprecated in 0.27 and REMOVED in 2.x (MIGRATION_STABLE_UNSTABLE.md: "This upgrade also removes the deprecated v1 connection classes... Both v1 entrypoints now use the app API"). The modern stdio pattern (src/examples/client.ts) is: `spawn()` the agent, wrap pipes with `Writable.toWeb(child.stdin)` / `Readable.toWeb(child.stdout)`, and build the stream with `acp.ndJsonStream(writable, readable)`.
- Modern client API (src/v1/stable/bindings.ts, confirmed in published dist/v1/stable/bindings.d.ts):
  - `client(options?: { name?: string }): ClientApp` (line 1808).
  - `ClientApp.onRequest(method, handler)` / `.onNotification(method, handler)` - fluent; method literals from `methods.client.*` give typed `ctx.params`; `onRequest("*"|onNotification("*", handler)` registers a RAW fallback after normal dispatch (wildcard handlers receive raw params, no parser allowed).
  - `ClientApp.connect(stream): ClientConnection` ({agent: ClientContext, signal, closed, close()}) and `connectWith(stream, async (ctx: ClientContext) => ...)` (line 1574-ish; example uses connectWith).
  - `ClientContext.request(methods.agent.X, params, options?)` typed per method; `notify(method, params)`; `buildSession(cwd | NewSessionRequest)` -> `SessionBuilder` {withMcpServer, withAdditionalDirectories, toRequest, start(): Promise<ActiveSession>, withSession(op)}.
  - `ActiveSession`: `sessionId`, `modes`, `meta`, `newSessionResponse`, `prompt(string | ContentBlock | ContentBlock[]): Promise<PromptResponse>`, `nextUpdate(): Promise<ActiveSessionMessage>` where ActiveSessionMessage = `{kind:"session_update", notification, update} | {kind:"stop", response, stopReason}`, `readText()`, `dispose()`. Updates are queued in arrival order per session by an internal SessionUpdateRouter.
  - `TerminalHandle` helper class (currentOutput/waitForExit/kill/release) exists for calling client terminal methods.
  - Method constants (src/v1/stable/methods.ts + schema literals): agent: `initialize`, `authenticate`, `logout`, `session/new`, `session/load`, `session/list`, `session/delete`, `session/resume`, `session/close`, `session/set_mode`, `session/set_config_option`, `session/prompt`, `session/cancel`; client: `session/request_permission`, `session/update`, `fs/write_text_file`, `fs/read_text_file`, `terminal/create`, `terminal/output`, `terminal/release`, `terminal/wait_for_exit`, `terminal/kill`, `elicitation/create`, `elicitation/complete`; protocol: `$/cancel_request`. Usage: `methods.agent.session.prompt`, `methods.client.fs.readTextFile`, etc.
  - Dispatch semantics (core/jsonrpc.ts): one message per event-loop task in receive order, but async handlers can run concurrently - ActiveSession's queue preserves arrival order; handler throws -> converted to JSON-RPC error for requests, logged for notifications; unhandled requests -> -32601; `session/close`/`session/delete` `-32002` is mapped to success by the SDK (treatSessionNotFoundAsSuccess).
  - **Unknown `session/update` variant behavior**: stable v1 `zSessionUpdate` is a CLOSED union (src/v1/schema/zod.gen.ts:2336; no catch-all, no `_`-tag variant; v1/unstable union is also closed). An unknown `sessionUpdate` tag makes `zSessionNotification.parse` throw inside the router; dispatch catches it, logs `Error handling notification {...}`, and drops the message - the connection stays alive but the raw unknown update is NOT delivered to handlers. (`UnknownVariant` catch-alls exist only in v2/unstable types.) Unknown notification METHODS (e.g. `_`-prefixed extensions) do reach the `"*"` fallback.

## 3. npm verification (REVISION-2)

- `https://registry.npmjs.org/@agentclientprotocol/sdk/latest` -> version **2.9.1**; `dist-tags.latest = "2.9.1"`; published **2026-11-21T14:43:12.052Z** (from full-doc `time` map; `time.modified` 2026-11-21T14:43:12.658Z).
- exports map as in section 2; `main: dist/v1/stable/acp.js`, `types: dist/v1/stable/acp.d.ts`; peerDeps zod + optional MCP server; provenance attestation present (SLSA predicateType slsa.dev/provenance/v1, trusted publisher GitHub Actions).
- Tarball `sdk-2.9.1.tgz` downloaded and inspected: `dist/v1/stable/acp.d.ts` declares `ndJsonStream(...)` and re-exports `PROTOCOL_VERSION`, `AGENT_METHODS`, `CLIENT_METHODS`, `PROTOCOL_METHODS`; `dist/v1/stable/bindings.d.ts` declares `function client(options?)`, `class ClientApp` with `connectWith<T>(target, op)`, `onRequest(method: "*", ...)`, `onNotification(method: "*", ...)`, `class ActiveSession` (`prompt(...)`, `nextUpdate()`), `class SessionBuilder`, `class TerminalHandle`. => The published package exposes exactly the modern `client()` API used by the examples. Older 0.x line (0.4.5-0.13.x) had the legacy `dist/acp.js` layout; do not use.

## 4. Compatibility matrix

| ACP feature | Spec ref (url + section) | SDK support (v1 stable export) | Our client plan | Notes |
|---|---|---|---|---|
| initialize + version negotiation | /protocol/v1/initialization.md | `ctx.request(methods.agent.initialize, {protocolVersion: PROTOCOL_VERSION /*1*/, clientCapabilities, clientInfo})`; `PROTOCOL_VERSION` export | Send 1; require response == 1 else close | v1=1, v2=2 (preview); omitted caps = unsupported |
| clientCapabilities (fs, terminal, auth.terminal, elicitation, plan, session.*) | initialization.md#client-capabilities | typed `InitializeRequest.clientCapabilities` | Advertise only what we implement: fs read+write, terminal, elicitation form (url later), plan/session caps as decided | elicitation `{}` advertises nothing (differs from MCP) |
| agentInfo / agentCapabilities | initialization.md | typed `InitializeResponse` | Gate load/list/resume/close/delete/set_mode on advertised caps | sessionCapabilities.{list,delete,resume,close,additionalDirectories,systemPrompt} |
| authenticate / logout | /protocol/v1/authentication.md | `methods.agent.authenticate`, `methods.agent.logout` | Implement if authMethods non-empty; terminal auth needs `auth.terminal` cap + terminal support | -32000 auth_required possible on session/new |
| session/new | session-setup.md#creating-a-session | `ctx.buildSession(cwd).withMcpServer(...).start()` -> ActiveSession; or `ctx.request(methods.agent.session.new, ...)` | Use buildSession(cwd) with mcpServers: [] | Response may include modes + configOptions |
| session/load (replay) | session-setup.md#loading-sessions | `methods.agent.session.load` | Only if `loadSession` true; drain session/update replay before response | compaction replay needs session.compaction cap |
| session/resume | session-setup.md#resuming-sessions | `methods.agent.session.resume` | Only if sessionCapabilities.resume | no replay |
| session/list | session-list.md | `methods.agent.session.list` | Only if sessionCapabilities.list; follow nextCursor opaquely | cwd filter optional |
| session/delete | session-delete.md | `methods.agent.session.delete` | Only if sessionCapabilities.delete; -32002 = success (SDK maps it) | idempotent |
| session/close | session-setup.md#closing-active-sessions | `methods.agent.session.close` | Only if sessionCapabilities.close; -32002 = success (SDK maps it) | cancels ongoing work |
| session/prompt | prompt-turn.md#1-user-message | `ActiveSession.prompt(...)` or `ctx.request(methods.agent.session.prompt, {sessionId, prompt})` | ActiveSession.prompt; await stop via nextUpdate loop or the returned promise | Content per promptCapabilities (baseline text + resource_link) |
| session/cancel | prompt-turn.md#cancellation | `ctx.notify(methods.agent.session.cancel, {sessionId})` | Send on user cancel; also answer pending permissions with `cancelled` and mark tool calls cancelled | agent must return stopReason cancelled |
| $/cancel_request | cancellation.md | `methods.protocol.cancelRequest` (notify); SDK auto-sends on AbortSignal | Support AbortSignal in SendRequestOptions; answer pending with -32800 | optional per spec |
| session/set_mode | session-modes.md | `methods.agent.session.setMode` | Optional; modes deprecated -> prefer config options | current_mode_update notification |
| session/set_config_option | session-config-options.md | `methods.agent.session.setConfigOption` | Preferred config path; response = full configOptions | boolean type needs client cap |
| session/update: chunks (user/agent/thought) | prompt-turn.md#session-updates | `methods.client.session.update` onNotification; ActiveSession.nextUpdate(); type SessionUpdate | Append by messageId; discriminated union | messageId optional, agent-owned |
| session/update: tool_call / tool_call_update | tool-calls.md | same | Key by toolCallId; statuses pending/in_progress/completed/failed; content types incl. diff/terminal/session | content replaces array on update |
| session/update: plan (+plan_update/plan_removed) | agent-plan.md | same | Advertise `plan: {}` if we want plan_update/plan_removed, else plain plan | full-replace semantics |
| session/update: available_commands_update | slash-commands.md | same | Replace command list | - |
| session/update: current_mode_update | session-modes.md#from-the-agent | same | Update current mode | - |
| session/update: config_option_update | session-config-options.md#from-the-agent | same | Replace full config state | - |
| session/update: session_info_update | session-list.md#updating-session-metadata | same | Patch title/updatedAt/_meta | - |
| session/update: usage_update | prompt-turn.md#session-usage-updates | same | Store used/size/cost | cost optional, currency ISO 4217 or unit |
| session/update: notice | prompt-turn.md#session-notices | same | Only if we advertise session.notices; render toast; open enum severity | live event, not history |
| session/update: compaction_update / compaction_summary_chunk | prompt-turn.md#session-compaction | same | Only if session.compaction advertised; patch by compactionId | omission/null patch semantics |
| session/update: subagent_update / session_message(_chunk) | subagents.md, prompt-turn.md#session-directed-messages | same (stable v1) | Only if subagents cap; child sessions are restricted | session_message needs messageId |
| session/request_permission | tool-calls.md#requesting-permission | `onRequest(methods.client.session.requestPermission, ctx => ...)` returns `{outcome:{outcome:"selected",optionId}}` or `{outcome:{outcome:"cancelled"}}` | Implement with user prompt or policy; MUST answer cancelled on session/cancel | option kinds allow_once/allow_always/reject_once/reject_always |
| elicitation/create | elicitation.md | `onRequest(methods.client.elicitation.create, ...)` -> accept{content?}/decline/cancel | form mode now, url mode later | unadvertised mode -> agent gets -32602 |
| elicitation/complete | elicitation.md#url-completion | `onNotification(methods.client.elicitation.complete, ...)` | Ignore unknown/completed IDs | agent->client notification |
| fs/read_text_file | file-system.md#reading-files | `onRequest(methods.client.fs.readTextFile, ...)` -> {content} | Implement w/ root-set check; -32002 if missing | cap fs.readTextFile |
| fs/write_text_file | file-system.md#writing-files | `onRequest(methods.client.fs.writeTextFile, ...)` -> {} | Implement; confirm sensitive paths | cap fs.writeTextFile |
| terminal/create | terminals.md#executing-commands | `onRequest(methods.client.terminal.create, ...)` -> {terminalId} | Implement process spawn; honor outputByteLimit truncation at char boundary | cap terminal: true |
| terminal/output | terminals.md#getting-output | `onRequest(methods.client.terminal.output, ...)` -> {output, truncated, exitStatus?} | Return captured output | - |
| terminal/wait_for_exit | terminals.md#waiting-for-exit | `onRequest(methods.client.terminal.waitForExit, ...)` -> {exitCode?, signal?} | Resolve on process exit | - |
| terminal/kill | terminals.md#killing-commands | `onRequest(methods.client.terminal.kill, ...)` | Kill but keep id valid | - |
| terminal/release | terminals.md#releasing-terminals | `onRequest(methods.client.terminal.release, ...)` | Kill if running; invalidate id | agent MUST call |
| Errors | error.md | `RequestError`; thrown handler errors -> JSON-RPC error | Map -32000/-32002/-32800/-32601/-32602; unknown code = generic failure | -32002 on close/delete = success |
| Extensibility (_meta, `_` methods, custom caps) | extensibility.md | `onRequest("*")` / `onNotification("*")` raw fallbacks; custom methods via onRequest("_x/y", parser, handler) | Log+ignore unknown notifications; answer unknown requests -32601 (SDK default) | never add root fields |

## 5. Recommended client code shape (Node >= 20, ESM, SDK 2.9.1)

```ts
import { spawn } from "node:child_process";
import { Writable, Readable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk"; // dist/v1/stable; needs peer dep zod installed

// 1. spawn agent (vibe-acp) over stdio and adapt pipes to web streams
const child = spawn("vibe-acp", [], { stdio: ["pipe", "pipe", "inherit"] });
const stream: acp.Stream = acp.ndJsonStream(
  Writable.toWeb(child.stdin!),                                  // output -> agent stdin
  Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,   // agent stdout -> input
);

// 2. build the client app: register agent->client handlers, then connectWith
const turn = await acp
  .client({ name: "our-acp-client" })
  .onRequest(acp.methods.client.session.requestPermission, (ctx) =>
    askUser(ctx.params))                                          // -> { outcome: { outcome: "selected", optionId } } | { outcome: { outcome: "cancelled" } }
  .onRequest(acp.methods.client.fs.readTextFile, (ctx) => fsRead(ctx.params))     // -> { content }
  .onRequest(acp.methods.client.fs.writeTextFile, (ctx) => fsWrite(ctx.params))   // -> {}
  .onRequest(acp.methods.client.terminal.create, (ctx) => termCreate(ctx.params)) // -> { terminalId }
  .onRequest(acp.methods.client.terminal.output, (ctx) => termOutput(ctx.params))
  .onRequest(acp.methods.client.terminal.waitForExit, (ctx) => termWait(ctx.params))
  .onRequest(acp.methods.client.terminal.kill, (ctx) => termKill(ctx.params))
  .onRequest(acp.methods.client.terminal.release, (ctx) => termRelease(ctx.params))
  .onRequest(acp.methods.client.elicitation.create, (ctx) => elicit(ctx.params))
  .onNotification(acp.methods.client.elicitation.complete, (ctx) => onElicDone(ctx.params))
  .onNotification("*", (msg) => logUnknownNotification(msg))       // raw fallback, never throws
  .connectWith(stream, async (ctx) => {
    // 3. initialize + negotiate (send our latest = 1; never send 2)
    const init = await ctx.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,                      // 1
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
        // elicitation: { form: {} }, plan: {}, session: { notices: {} }, ... only what we implement
      },
      clientInfo: { name: "our-acp-client", version: "0.1.0" },
    });
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
      throw new Error(`agent requires protocol v${init.protocolVersion}, we support v1`); // spec: close
    }

    // 4. session lifecycle
    const session = await ctx.buildSession(process.cwd()).start(); // session/new
    // low-level equivalents:
    //   ctx.request(acp.methods.agent.session.load, { sessionId, cwd, mcpServers: [] })
    //   ctx.request(acp.methods.agent.session.list, { cwd?, cursor? })
    //   ctx.request(acp.methods.agent.session.resume, { sessionId, cwd, mcpServers: [] })
    //   ctx.request(acp.methods.agent.session.close, { sessionId })
    //   ctx.request(acp.methods.agent.session.delete, { sessionId })
    //   ctx.request(acp.methods.agent.session.setMode, { sessionId, modeId })
    //   ctx.request(acp.methods.agent.session.setConfigOption, { sessionId, configId, value })

    // 5. prompt turn + subscribe to session/update
    const promptP = session.prompt("hello");                      // -> Promise<PromptResponse { stopReason }>
    for (;;) {
      const m = await session.nextUpdate();                       // arrival-ordered queue
      if (m.kind === "stop") return m.response;                   // turn finished
      applyUpdate(m.update);                                      // switch (m.update.sessionUpdate) { ... default: tolerate }
    }
    // cancel: ctx.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
  });
```

Exact import paths: `@agentclientprotocol/sdk` (v1 stable - use this), `@agentclientprotocol/sdk/unstable` (v1 + unstable updates), `@agentclientprotocol/sdk/experimental/v2` (v2 draft - do NOT use), `@agentclientprotocol/sdk/schema/v1/schema.json` (raw schema). Install: `npm i @agentclientprotocol/sdk@^2.9.1 zod@^3.25.76` (zod is a required peer).

## 6. Bidirectional communication pattern

- One `Stream` ({writable, readable} of AnyMessage) carries both directions; `ndJsonStream` frames ND-JSON over the stdio pipes. No hand-rolled JSON-RPC.
- client -> agent: `ctx.request(methods.agent.*, params)` / `ctx.notify(methods.agent.session.cancel, ...)` inside `connectWith`, or `ActiveSession.prompt()`.
- agent -> client requests: `onRequest(methods.client.*, ctx => ...)`; `ctx.params` is zod-validated; return value becomes `result`; thrown error becomes JSON-RPC `error`.
- agent -> client notifications: `onNotification(methods.client.session.update, ...)` and/or the per-session `ActiveSession.nextUpdate()` queue; plus `onNotification("*", raw)` fallback for anything unrecognized. Notifications never get responses; handler exceptions are only logged by the SDK, connection stays up.
- The SDK dispatches messages one per task in receive order but does not await async handlers; `ActiveSession` serializes a session's updates in arrival order - prefer it over a raw onNotification for state consistency, or chain your own per-session promise.

## 7. Protocol evolution / extensibility / negotiation strategy

- `protocolVersion` is a single MAJOR integer. Existing values: **1** (stable v1, `PROTOCOL_VERSION = 1` in src/v1/schema/index.ts) and **2** (v2 draft/preview docs at /protocol/v2/, SDK `PROTOCOL_VERSION = 2` in src/v2, export `./experimental/v2`). Strategy: always send `protocolVersion: 1`; if the agent answers with a version we do not support (e.g. 2), close the connection and inform the user (spec SHOULD). Never send 2 to "future-proof"; v2 is draft and its semantics differ (e.g. UnknownVariant catch-alls, required session methods).
- Non-breaking evolution happens via capabilities and new optional fields, not version bumps: treat omitted capabilities as unsupported; ignore unknown fields (the SDK's zod schemas strip/salvage unknowns via defaultOnError and preserve `_meta`); open string enums (notice severity, compaction status, config categories) may gain unknown values - preserve them, do not map exhaustively; `_`-prefixed values/methods are implementation-specific extensions.
- Do not add root-level fields to spec types; put custom data in `_meta`; custom methods must start with `_`; answer unknown requests with -32601 (SDK default) and ignore unknown notifications.

## 8. Unknown-update tolerance strategy for our state manager

- Model updates as the SDK's discriminated union on `update.sessionUpdate`; handle all 19 stable v1 variants explicitly; `default:` branch must (a) never throw, (b) log the raw tag, (c) stash the raw update (`update as unknown as Record<string, unknown>` plus `_meta`) in an `unknownUpdates` audit list, (d) leave existing state untouched.
- Known SDK behavior to design around: in v1 stable an unknown `sessionUpdate` tag fails zod parsing inside the SDK router, so the SDK logs `Error handling notification` and DROPS it - it will not reach `onNotification("*")` either (the router runs first and throws). The connection survives. Therefore the `"*"` fallback only sees unknown notification METHODS (e.g. `_`-prefixed extensions), not unknown update variants; if we ever need raw unknown update payloads, that requires v2/unstable (`UnknownVariant`) or a custom transport-level tap - out of scope for v1.
- Capability discipline is the primary tolerance mechanism: only advertise `plan`, `session.notices`, `session.compaction`, `subagents` if we handle those variants; agents MUST NOT send them otherwise.
- Preserve open-enum strings (severity, status, category) verbatim in state; render generically for unknown values.
- For `session/load` replay, the same update handler runs; compaction replay only arrives if we advertised `session.compaction`.

## 9. Compatibility problems / risks

1. **SDK major-version API drift**: 2.x removed the legacy `AgentSideConnection`/`ClientSideConnection` classes (deprecated since 0.27). Our mandate (modern `client()` API, no hand-rolled JSON-RPC) matches 2.x. Pin `@agentclientprotocol/sdk@^2.9.1`; expect breaking changes at majors. Do not mix 0.x docs/examples.
2. **Required peer dep `zod`** (^3.25.76 || ^4.0.0) must be installed explicitly; package is ESM-only (`"type":"module"`, exports map) - our TS config must use NodeNext/ESM resolution. No `engines` field, but the API relies on global web streams (Node >= 18), so Node >= 20 is fine.
3. **v2 preview hazard**: if `vibe-acp` answers `initialize` with `protocolVersion: 2`, spec says close; we must NOT send 2 and must not import `./experimental/v2` "just in case".
4. **Closed SessionUpdate union in v1 stable**: unknown update variants are dropped (logged) by the SDK, not delivered - see section 8; plan the audit-list fallback accordingly. v1 `/unstable` adds extra variants (prompt_suggestions_update, cursor_update) but the union is still closed.
5. **Capability-gated updates**: plan_update/plan_removed, notice, compaction_*, subagent/session_message* only arrive if advertised in `clientCapabilities`; elicitation modes need explicit non-null `form`/`url` (ACP differs from MCP here - `{}` means none).
6. **Concurrency**: SDK handlers for different messages can run concurrently; use `ActiveSession.nextUpdate()` (arrival-ordered per session) or serialize per-session work.
7. **Idempotency/error mapping**: SDK already maps `-32002` on session/close and session/delete to success; handle `-32000` (auth_required), `-32800` (cancelled - NOT a user-facing error), `-32002` (unknown session/file/terminal).
8. **Security obligations on our side**: we execute `fs/*` and `terminal/*` ourselves - enforce the session root set (cwd + additionalDirectories) at time of use, confirm writes to execution-controlling files, neutralize terminal escape sequences in displayed output, treat all agent content as untrusted, never put credentials in `_meta`.
9. **Message size limits**: ND-JSON stream enforces a max message size (`DEFAULT_MAX_MESSAGE_BYTES`, configurable via `NdJsonStreamOptions`); terminal output should rely on `outputByteLimit` truncation (char-boundary) rather than huge messages.
10. **Batches unsupported**: SDK answers JSON arrays with `-32600`/`id: null`; never send arrays.
11. **Modes deprecation**: `session/set_mode`/`modes` will be removed in a future version; prefer `configOptions` + `session/set_config_option`, but still handle `current_mode_update` while agents send both.
12. **vibe-acp specifics unverified**: its `agentCapabilities` (loadSession, sessionCapabilities.*, authMethods) are only known after `initialize` - gate session/load|list|resume|close|delete and authenticate/logout on them at runtime. (gap: vibe-acp's own implementation docs not yet researched.)

## 10. References

- Spec v1 (read 2026-11-23): overview, initialization, authentication, session-setup, session-list, session-delete, prompt-turn, content, tool-calls, agent-plan, elicitation, file-system, terminals, session-config-options, session-modes, slash-commands, subagents, transports, cancellation, error, extensibility, security, schema - all under https://agentclientprotocol.com/protocol/v1/ (index: https://agentclientprotocol.com/llms.txt). v2 preview: /protocol/v2/ + announcement "ACP v2 is available in Preview".
- SDK repo: https://github.com/agentclientprotocol/typescript-sdk @ 127bd0d (v2.9.1): package.json, src/v1/stable/{acp,bindings,methods}.ts, src/v1/schema/{index,types.gen,zod.gen}.ts, src/core/{jsonrpc,stream,schema-deserialize}.ts, src/examples/client.ts, MIGRATION_0.26_0.27.md, MIGRATION_STABLE_UNSTABLE.md, README.md.
- npm: https://registry.npmjs.org/@agentclientprotocol/sdk (latest 2.9.1, published 2026-11-21T14:43:12.052Z; exports map; tarball sdk-2.9.1.tgz dist/v1/stable verified).
- Libraries page: https://agentclientprotocol.com/libraries/typescript.md.
