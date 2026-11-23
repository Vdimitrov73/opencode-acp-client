# ACP v1 compatibility matrix: opencode-acp-client <-> vibe-acp

Task T06, plan 20261123-opencode-acp-client. Read-only consolidation, 2026-11-23.
Sources (all read in full, scan mode):
- docs/research/vibe-harness.md (T01) - vibe-acp behavior, cited as `vibe/<file>:<line>`
  (repo github.com/mistralai/mistral-vibe @ 3.1.4, python SDK agent-client-protocol==0.11.0)
- docs/research/acp-protocol.md (T02) - spec v1 + TS SDK, cited as `T02 sec. N`
- docs/research/community-implementations.md sec. 5 (T03) - cross-source gotchas, cited as `T03 sec. 5`

SDK column = export from `@agentclientprotocol/sdk@2.9.1` (npm latest 2.9.1, published
2026-11-21; root export = `dist/v1/stable/acp.js`, v1 stable, PROTOCOL_VERSION = 1; T02 sec. 2-3).
Spec column = https://agentclientprotocol.com/protocol/v1/<page>.md (T02 sec. 1, 10).

Client support legend: `implemented` = handler exists in our client code;
`planned` = in scope for the plan, not yet written; `not` = deliberately out of scope.
At consolidation time (pre-implementation) everything in scope is `planned`.

## 1. Full compatibility matrix

### 1.1 Lifecycle: client -> agent methods

| ACP feature | Spec ref (URL + section) | SDK support (2.9.1 export) | Our client support | vibe-acp behavior (repo file:line) |
|---|---|---|---|---|
| initialize (protocolVersion negotiation) | /protocol/v1/initialization.md | `ctx.request(methods.agent.initialize, {protocolVersion: PROTOCOL_VERSION /*1*/, clientCapabilities, clientInfo})`; `PROTOCOL_VERSION` export (=1) | planned: send 1, require response == 1 else close with clear error | Ignores client's protocolVersion (`del protocol_version`, vibe/acp/agent.py:485) and ALWAYS answers `protocolVersion = 1` (agent.py:532; SDK acp/meta.py:49 PROTOCOL_VERSION=1). Never attempt v2 (T01 sec. 6, 15.1) |
| initialize clientCapabilities: fs / terminal / elicitation | /protocol/v1/initialization.md#client-capabilities | typed `InitializeRequest.clientCapabilities` | planned: advertise only implemented handlers (sec. 2) | Reads `fs.readTextFile`/`fs.writeTextFile` -> enables fs client tools (agent.py:690-694); `terminal: true` -> terminal tool (agent.py:695-696); `elicitation.form` -> user-input questions, else interactive tools disabled (agent.py:680-684, 613-617) (T01 sec. 6) |
| initialize clientCapabilities._meta opt-ins (browser-auth-delegated, terminal-auth) | /protocol/v1/extensibility.md (`_meta` custom data) | pass-through in `clientCapabilities._meta` | planned: send `{"browser-auth-delegated": true, "terminal-auth": true}` to get extra auth methods | `browser-auth-delegated` method only if `_meta["browser-auth-delegated"]=true`; terminal method `vibe-setup` only if `_meta["terminal-auth"]=true` (agent.py:488-514, vibe/acp/auth.py:168-175) (T01 sec. 4, 6) |
| initialize response: agentCapabilities | /protocol/v1/initialization.md | typed `InitializeResponse.agentCapabilities` | planned: gate features on advertised caps at runtime | Advertises `loadSession: true`, `promptCapabilities {audio:false, embeddedContext:true, image:true}`, `sessionCapabilities {close:{}, list:{}, fork:{}}`, `agentInfo {name:"@mistralai/mistral-vibe", ...}` (agent.py:520-538) (T01 sec. 6) |
| authenticate + authMethods (browser-auth, browser-auth-delegated, terminal vibe-setup) | /protocol/v1/authentication.md | `methods.agent.authenticate`; `methods.agent.logout` | planned: call `authenticate` with offered methodId; run terminal method `vibe-setup` in OUR terminal | `initialize` does NOT require auth; returns authMethods: `browser-auth` always (if provider supports), `browser-auth-delegated` if opted in, terminal `vibe-setup` (runs `vibe-acp --setup`) if opted in (agent.py:478-539, 542-545; auth.py:177-184, 224-252). JetBrains.* clients already authed get empty authMethods (agent.py:515-519). Re-auth on same tenant = empty success (auth.py:237-241). Ext `_/auth/status`, `_/auth/signOut` (agent.py:1184-1195) (T01 sec. 4) |
| session/new (cwd, mcpServers, additionalDirectories) | /protocol/v1/session-setup.md#creating-a-session | `ctx.buildSession(cwd).withMcpServer(...).withAdditionalDirectories(...).start()` -> ActiveSession; low-level `methods.agent.session.new` | planned | Params `cwd` (required), `mcpServers`, `additionalDirectories` (unstable) (agent.py:548-562, 618-629). Response: sessionId, modes, configOptions, `_meta` trust info. Unauthenticated -> -32000 (agent.py:631-636). Project config keyed off SESSION cwd, only if trusted (agent.py:548-562; harness_manager:103-131) (T01 sec. 5, 10) |
| session/prompt | /protocol/v1/prompt-turn.md | `ActiveSession.prompt(string \| ContentBlock[])` -> Promise<PromptResponse{stopReason}>; low-level `methods.agent.session.prompt` | planned | Params sessionId + prompt[] (text/image/resource/resource_link). Slash commands may short-circuit (agent.py:829, 813-903). stopReason: end_turn (agent.py:900), cancelled (agent.py:863-872), max_tokens (:877), max_turn_requests / refusal via _early_stop_reason (:294-303) (T01 sec. 8, 10) |
| session/cancel | /protocol/v1/prompt-turn.md#cancellation, /protocol/v1/cancellation.md | `ctx.notify(methods.agent.session.cancel, {sessionId})`; `$/cancel_request` = `methods.protocol.cancelRequest` | planned: send on user cancel; answer pending permissions with `cancelled`; mark tool calls cancelled | Cancels running turn; pending session/prompt then returns stopReason "cancelled" (agent.py:1000-1006, 863-872) (T01 sec. 10) |
| session/load (loadSession gate, full-history replay, unknown id) | /protocol/v1/session-setup.md#loading-sessions | `methods.agent.session.load` | planned: only if `agentCapabilities.loadSession` true; drain replayed session/update burst before/while awaiting response | Creates resumed session, pages FULL stored history (pages of 500, `_load_complete_history` agent.py:663-669) and REPLAYS it as session/update notifications before responding (agent.py:573-599, 592). Unknown sessionId -> code -32602 `Session not found: <id>` with data.session_id (agent.py:637-640; exceptions.py:78-84). NOTE: spec says unknown session -> -32002; vibe uses -32602 here (sec. 6, P6). Added in vibe >= 2.2.0 -> capability-gate, no version check (T01 sec. 13) |
| session/list | /protocol/v1/session-list.md | `methods.agent.session.list` | planned: if `sessionCapabilities.list`; follow nextCursor opaquely, tolerate absence | Params cwd (optional filter), cursor IGNORED (`del cursor`, agent.py:1055); returns sessions [{sessionId, cwd, title, updatedAt}] from persisted store, title falls back to first-message preview (agent.py:1052-1071). No server-side pagination (T01 sec. 10, 15.4) |
| session/resume (unstable) | /protocol/v1/session-setup.md#resuming-sessions | `methods.agent.session.resume` (unstable surface) | planned: only if `sessionCapabilities.resume`; no replay | If session not live in this process it is re-created via ResumeSessionIntent; returns empty response (agent.py:1158-1180). Enabled agent-side via `use_unstable_protocol=True` (agent.py:1839-1845) (T01 sec. 6, 10) |
| session/fork (unstable) | /protocol/v1/session-setup.md (fork at message id) | low-level `ctx.request("session/fork", ...)` / unstable export (not in T02's stable methods enumeration) | planned: only if `sessionCapabilities.fork` | Fork at a message id (agent.py:1125-1139+); advertised in sessionCapabilities.fork (agent.py:520-538). Unstable - gate on capability, tolerate absence (T01 sec. 10, 15.2) |
| session/close | /protocol/v1/session-setup.md#closing-active-sessions | `methods.agent.session.close`; SDK maps -32002 to success (`treatSessionNotFoundAsSuccess`) | planned: only if `sessionCapabilities.close`; treat -32002 as success | Closes and removes the live session; unknown id -> SessionNotFoundError (agent.py:1009-1023) (T01 sec. 10) |
| session/set_session_mode | /protocol/v1/session-modes.md | `methods.agent.session.setMode` | planned (modes API deprecated in spec; prefer config options, still handle) | Switches approval policy (agent.py:1074-1082) (T01 sec. 10) |
| session/set_config_option | /protocol/v1/session-config-options.md | `methods.agent.session.setConfigOption` -> full configOptions list | planned: preferred config path | Supported ids `mode`, `agent`, `model`, `thinking`, `max_turns`, `max_tokens`; anything else -> InvalidRequestError -32602 (agent.py:1085-1122) (T01 sec. 10) |
| ext session/delete (`_/session/delete`) | /protocol/v1/session-delete.md + extensibility (`_` prefix) | low-level `ctx.request("_/session/delete", ...)`; stable `methods.agent.session.delete` exists when `sessionCapabilities.delete` | planned: via ext method as vibe implements it; treat -32002 as success | Exists as ext method `session/delete` (agent.py:1234); `_/`-prefixed on the wire (agent.py:401-413) (T01 sec. 7, 10) |

### 1.2 session/update variants (agent -> client notification)

Spec v1 catalog = 19 variants (T02 sec. 1.5): the 9 vibe emits below + `plan_update`, `plan_removed`, `current_mode_update`, `usage_update`, `notice`, `compaction_update`, `compaction_summary_chunk`, `subagent_update`, `session_message`, `session_message_chunk` (the latter groups capability-gated: plan_update/plan_removed need `plan:{}`, notice needs `session.notices`, compaction_* need `session.compaction`, subagent/session_message* need `subagents`).
SDK: `onNotification(methods.client.session.update, ...)` and/or `ActiveSession.nextUpdate()` (arrival-ordered per session); type `SessionUpdate` discriminated union on `update.sessionUpdate`. v1 stable union is CLOSED - unknown tags are dropped (logged) by the SDK router, see sec. 4 (T02 sec. 2, 8).

| Update variant | Spec ref | SDK support | Our client support | vibe-acp behavior (repo file:line) |
|---|---|---|---|---|
| user_message_chunk | /protocol/v1/prompt-turn.md | SessionUpdate; nextUpdate() | planned: append by messageId | Emitted on load replay + live (session_updates.py:303; agent.py:592, 765) |
| agent_message_chunk (text DELTAS) | /protocol/v1/prompt-turn.md | SessionUpdate | planned: live updates are deltas (`current[len(previous):]`, session_updates.py:~800); append per messageId | session_updates.py:309 |
| agent_thought_chunk | /protocol/v1/prompt-turn.md | SessionUpdate | planned: render separately from message text | session_updates.py:315-326 |
| tool_call (ToolCallStart) | /protocol/v1/tool-calls.md | SessionUpdate | planned: key by toolCallId | session_updates.py:337; kind from `_TOOL_KINDS` (read/edit/delete/move/search/execute/think/fetch/switch_mode/other), status pending/in_progress/completed/failed, locations, rawInput/rawOutput |
| tool_call_update (ToolCallProgress) incl. diff content + terminal refs | /protocol/v1/tool-calls.md (diff/terminal are ToolCallContent item types, NOT update variants) | SessionUpdate | planned: content REPLACES whole array on update | session_updates.py:371; `diff` content = FileEditToolCallContent {path, oldText, newText} (session_updates.py:421-485); terminal refs for shell via tool_io.py:76-85 |
| plan | /protocol/v1/agent-plan.md | SessionUpdate | planned: whole-block replace render | From todo entries; entries content/status(pending|in_progress|completed)/priority(low|medium|high) (session_updates.py:748). This is the plan surface, not a mode flag (T01 sec. 8) |
| session_info_update | /protocol/v1/session-list.md#updating-session-metadata | SessionUpdate | planned: patch title/updatedAt | session_updates.py:816 |
| available_commands_update | /protocol/v1/slash-commands.md | SessionUpdate | planned: replace command list | Sent shortly after session start (`_send_initial_commands`, agent.py:1810-1812) |
| config_option_update | /protocol/v1/session-config-options.md#from-the-agent | SessionUpdate | planned: replace full config state | Pushed on config change (agent.py:1814-1821) |
| spec v1 catalog extras (plan_update/plan_removed, current_mode_update, usage_update, notice, compaction_*, subagent_update, session_message(_chunk)) | T02 sec. 1.5 (pages: agent-plan.md, session-modes.md, prompt-turn.md, subagents.md) | SessionUpdate union (stable v1) | planned only for variants we advertise caps for; default branch never throws, logs raw tag, stashes in unknownUpdates audit list (sec. 4) | vibe sends `usage` as field on PromptResponse (unstable), not usage_update (agent.py:564, 733, 769, 869, 890). Ext notifications `_/session/retrying` (agent.py:775, :405), `_/config/changed` (:413, 408), `_/voice/*` (voice.py:42-44) - safe to ignore (T01 sec. 7) |

### 1.3 Agent -> client reverse requests

| Request | Spec ref | SDK support | Our client support | vibe-acp behavior (repo file:line) + security rule (sec. 3) |
|---|---|---|---|---|
| session/request_permission | /protocol/v1/tool-calls.md#requesting-permission | `onRequest(methods.client.session.requestPermission, ctx => ...)` -> `{outcome:{outcome:"selected",optionId}}` or `{outcome:{outcome:"cancelled"}}` | planned: interactive default-ask; MUST answer cancelled on session/cancel; fail-closed deny on error/abort | agent.py:915-923; options built dynamically by build_permission_options (utils.py:46-121): without path scopes `allow_once`, `allow_always`, `allow_always_permanent`, `reject_once`; with path scopes instead of allow_always: `allow_session_exact`, `allow_session_directory_recursive`, `allow_permanent_exact`, `allow_permanent_directory_recursive`. Mapping agent.py:924-966: allow_once->APPROVE, session scopes->APPROVE_FOR_SESSION, permanent->APPROVE_PERMANENTLY (pathScope exact\|directory_recursive), reject_once->DENY, **cancelled outcome = DENY** (decision initialized DENY, :924). Never hardcode option ids (T03 sec. 5.2) |
| elicitation/create | /protocol/v1/elicitation.md | `onRequest(methods.client.elicitation.create, ...)` -> accept{content?}/decline/cancel; `onNotification(methods.client.elicitation.complete, ...)` | planned ONLY if we advertise `elicitation.form`: form mode; refuse schemas we cannot fully render with -32602 rather than half-render (T03 sec. 4.2) | agent.py:976 (form mode); cancelled denies (agent.py:968-997). Gated by clientCapabilities.elicitation.form; unadvertised mode -> agent gets -32602. Without the cap, vibe disables interactive user-input tools (agent.py:613-617, 680-684). Form MUST NOT be used for secrets; url mode = OAuth-like |
| fs/read_text_file | /protocol/v1/file-system.md#reading-files | `onRequest(methods.client.fs.readTextFile, ctx => ({content}))` | planned, only if we advertise `fs.readTextFile`; root-set confinement + symlink-safe; -32002 if missing | tool_io.py:39-45 |
| fs/write_text_file | /protocol/v1/file-system.md#writing-files | `onRequest(methods.client.fs.writeTextFile, ctx => ({}))` | planned, only if we advertise `fs.writeTextFile`; client MUST create file if missing; confirm sensitive/execution-controlling paths; root-set confinement | tool_io.py:50-55 |
| terminal/create | /protocol/v1/terminals.md#executing-commands | `onRequest(methods.client.terminal.create, ...)` -> {terminalId}; `TerminalHandle` helper | planned, only if `terminal: true`; permission-gated spawn; honor outputByteLimit (char-boundary truncation) | tool_io.py:60-74 |
| terminal/output | /protocol/v1/terminals.md#getting-output | `onRequest(methods.client.terminal.output, ...)` -> {output, truncated, exitStatus?} | planned: return captured buffer | tool_io.py:101-106 |
| terminal/wait_for_exit | /protocol/v1/terminals.md#waiting-for-exit | `onRequest(methods.client.terminal.waitForExit, ...)` -> {exitCode?, signal?} | planned: resolve once on process exit | tool_io.py:91-96 |
| terminal/kill | /protocol/v1/terminals.md#killing-commands | `onRequest(methods.client.terminal.kill, ...)` | planned: kill, id stays valid | tool_io.py:109-111 |
| terminal/release | /protocol/v1/terminals.md#releasing-terminals | `onRequest(methods.client.terminal.release, ...)` | planned: kill if running, invalidate id; cleanup on session end (agent MUST call) | tool_io.py:115-117 |
| unknown / unadvertised reverse requests (e.g. mcp/connect) | /protocol/v1/extensibility.md (unknown requests SHOULD get -32601) | SDK default: unhandled requests -> -32601; `onRequest("*")` raw fallback available | policy: answer -32601 explicitly, never leave a reverse request unanswered (deadlocks the agent, T03 sec. 2.1) | vibe ACP path never calls mcp/connect|message|disconnect (connectors via ext `connectors/*`, agent.py:1644-1676) (T01 sec. 7) |

### 1.4 Error codes

| Code | Meaning (spec) | Spec ref | SDK support | Our client handling | vibe-acp behavior |
|---|---|---|---|---|---|
| -32700 | parse error | /protocol/v1/error.md | JSON-RPC layer; `RequestError` | fatal protocol error; close (stdout non-JSON = violation, T03 sec. 5.11) | stdio NDJSON; SDK 0.11.0 buffer 50 MB/message (acp/core.py) |
| -32600 | invalid request (incl. non-initialize before init, batches) | /protocol/v1/error.md, overview.md | SDK answers batches with single -32600 id:null | never send arrays; first call must be initialize | - |
| -32601 | method not found | /protocol/v1/error.md | SDK default for unhandled requests | our policy for unknown agent->client requests (sec. 3) | - |
| -32602 | invalid params | /protocol/v1/error.md | thrown handler errors -> JSON-RPC error | surface to user | vibe: unknown sessionId on session/load -> **-32602** "Session not found: <id>" data.session_id (agent.py:637-640; exceptions.py:78-84); unknown set_config_option id -> -32602 (agent.py:1085-1122) |
| -32603 | internal error | /protocol/v1/error.md | generic | surface to user | - |
| -32800 | request cancelled | /protocol/v1/cancellation.md | `$/cancel_request` = methods.protocol.cancelRequest; AbortSignal in SendRequestOptions | NOT a user-facing error; answer pending with -32800 | - |
| -32000 | auth required | /protocol/v1/error.md, authentication.md | mapped from handler throw | unauthenticated signal: surface "run official vibe CLI setup" (`vibe-acp --setup` / terminal auth method), NEVER read credentials | session/new (and prompt) with incomplete auth -> -32000 `Missing API key for <provider> provider.` (agent.py:631-636; exceptions.py:42-66). Also sniff message text for "auth_required"/"auth required" - other agents drift to -32001 (T03 sec. 5.1) |
| -32002 | resource not found (data.sessionId) | /protocol/v1/error.md | SDK maps -32002 on session/close + session/delete to SUCCESS | treat as success for close/delete; -32002 for missing files/unknown terminals on fs/terminal | spec-level; vibe uses -32602 for unknown session on load instead (sec. 6, P6) |
| -31001..-31008 | vibe app errors (non-standard range) | n/a (vibe extension; generic failure per spec) | surface as user-presentable failures | rate limit -31001, config -31002, conversation limit -31003, context too long -31004, refusal -31005, compaction failed -31006, invalid image -31007, images not supported -31008 (exceptions.py:31-46, 186-216; mapped to JSON-RPC errors on the turn, T01 sec. 8) |

## 2. Client capabilities we advertise, and why each is backed by an implemented handler

Policy (T02 sec. 1.2, 9.5; T03 sec. 4.2 ACP-CLIENT-OBLIGATIONS): omitted capability = unsupported;
NEVER advertise what we do not implement; `{elicitation: {}}` advertises NO mode (each mode must be
explicitly non-null - ACP differs from MCP).

| Capability sent in initialize | Advertised? | Backing implementation |
|---|---|---|
| `fs.readTextFile: true` | planned, only with handler | root-limited read: path resolved and confined to session root set (cwd + additionalDirectories) at time of use, symlink-safe (realpath stays inside root set); -32002 on missing file |
| `fs.writeTextFile: true` | planned, only with handler | root-limited write, same confinement; creates file if missing (spec MUST); user confirmation for execution/approval-controlling files (spec security, T02 sec. 1.7) |
| `terminal: true` | planned, only with ALL SIX terminal/* handlers registered | full lifecycle: create/output/wait_for_exit/kill/release; permission-gated spawn; cwd must be inside root set; outputByteLimit truncation at char boundary; buffers retained for output polling; release kills and invalidates; cleanup on session close/client shutdown; neutralize terminal escape sequences when displaying (T02 sec. 1.8, 9.8) |
| `elicitation: { form: {} }` | planned ONLY if form rendering implemented | form-mode elicitation handler; refuse unrenderable schemas with -32602; form never for secrets. If not implemented, omit entirely - vibe then disables interactive tools (agent.py:613-617) rather than sending elicitation (T01 sec. 6, 15.6) |
| `auth.terminal: true` + `_meta {"terminal-auth": true, "browser-auth-delegated": true}` | planned | we can run the terminal auth method (`vibe-setup`) in our own terminal and render the delegated two-step browser flow (agent.py:488-514) |
| `plan: {}`, `session.notices`, `session.compaction`, `subagents`, `session.configOptions.boolean` | NOT advertised initially | only advertise if we implement the corresponding update variants/handlers (capability discipline is the primary tolerance mechanism, T02 sec. 8) |
| `clientInfo {name, version}` | always | name prefix `JetBrains.` changes vibe auth behavior (agent.py:515-519) - we do not use it |

## 3. Agent -> client requests we support, and the security rule for each

| Reverse request | Support | Security rule |
|---|---|---|
| fs/read_text_file, fs/write_text_file | planned (handler pair) | project-root confinement: every path checked against the session root set (session/new cwd + additionalDirectories) AT TIME OF USE, symlink-safe (resolve realpath, reject escape); ask user before writes to execution/approval-controlling files; -32002 on missing file/unknown path (T02 sec. 1.7, 9.8) |
| terminal/create, output, wait_for_exit, kill, release | planned (full lifecycle) | permission-gated (goes through session/request_permission flow / approval policy); cwd inside root set; own policy on command/args/env; per-terminal output buffer with outputByteLimit truncation; release kills if running and invalidates id; kill all terminals on session close and client shutdown; neutralize ANSI/control sequences in displayed output (T02 sec. 1.8) |
| session/request_permission | planned, interactive default-ask | render options DYNAMICALLY (vibe sends 4-6 ids incl. path-scoped variants, never hardcode); answer selected optionId or cancelled; cancelled = deny at vibe (agent.py:924); on session/cancel answer ALL pending permissions with outcome cancelled; fail-closed: error/abort -> reject option or cancelled (T03 sec. 2.1, 5.2) |
| elicitation/create | planned (form only, if advertised) | validate requestedSchema fully renderable, else -32602; form not for secrets; cancelled/decline maps to deny |
| unknown reverse requests (mcp/*, anything unadvertised) | answer -32601 | never silence: an unanswered reverse request deadlocks the agent; log method + params (T02 sec. 1.1; T03 sec. 2.1) |
| session/update notifications incl. `_/`-prefixed ext (`_/session/retrying`, `_/config/changed`, `_/voice/*`) | consume known, ignore unknown | all agent-authored strings/paths/URIs untrusted: sanitize Markdown/HTML, no auto-open links, never put credentials in `_meta` (T02 sec. 1.12) |

## 4. Extensibility / unknown-update policy

- SDK v1 stable `SessionUpdate` is a CLOSED discriminated union (no catch-all): an unknown
  `sessionUpdate` tag fails zod parsing inside the SDK router, is logged ("Error handling
  notification"), and DROPPED - it never reaches `onNotification("*")`; the connection stays
  alive. The `"*"` wildcard fallback only sees unknown notification METHODS (e.g. `_`-prefixed
  extensions), which receive raw params (T02 sec. 2, 8; T03 sec. 5.6).
- Our policy: register `onNotification("*")` raw fallback (log + ignore, never throws) AND a
  state-store `default:` branch that never throws, logs the raw tag, stashes the raw update in an
  `unknownUpdates` audit list, and leaves existing state untouched (T02 sec. 8).
- Custom data goes in `_meta` only; we never add root fields to spec types; custom methods are
  `_`-prefixed; unknown requests get -32601 (T02 sec. 1.1, 7).
- Do NOT force protocol v2 and never import `./experimental/v2`: v2 is Preview per the spec site
  (/protocol/v2/); always send `protocolVersion: 1`. If an agent answers `protocolVersion: 2`,
  close the connection with a clear error per spec (SHOULD close and inform the user) (T02 sec. 7, 9.3).
  vibe always answers 1 (agent.py:485, 532), SDK 0.11.0 has no v2 (T01 sec. 6, 15.1).
- Open-enum strings (notice severity, compaction status, config categories) may gain unknown
  values: preserve verbatim in state, render generically (T02 sec. 7).
- Batches are unsupported: never send JSON arrays (SDK answers with -32600 id:null) (T02 sec. 9.10).

## 5. Vibe-specific behaviors to bake into the client

1. Unauthenticated session/new -> -32000 `Missing API key for <provider> provider.`
   (agent.py:631-636; exceptions.py:42-66). Surface the hint "run official vibe CLI setup"
   (`vibe-acp --setup`, or the `vibe-setup` terminal auth method we run ourselves). NEVER read,
   copy, log, or inject credentials: no keyring, no `~/.vibe/.env`; forward `MISTRAL_API_KEY`
   in the child env only if the user explicitly set it (process env beats .env anyway,
   vibe_schema.py:208-209) (T01 sec. 4, 14.4, 15.13).
2. session/load (and session/list) require vibe >= 2.2.0 (CHANGELOG 2.2.0); do NOT version-check -
   gate on `agentCapabilities.loadSession` from initialize instead (advertised, agent.py:522;
   T01 sec. 13). Read `agentInfo.version` for display only.
3. session/load replays the ENTIRE history as session/update notifications before responding
   (agent.py:590-592, 663-669): buffer/handle the burst, do not treat replay as live output;
   dedupe by message_id/tool_call_id if needed (T01 sec. 15.3).
4. vibe session/list ignores the `cursor` param (agent.py:1055): no server-side pagination;
   response may grow unbounded; still follow nextCursor opaquely if present (T01 sec. 15.4; T03 sec. 5.4).
5. Persistence is owned by vibe: prompt history `~/.vibe/vibehistory`, session transcripts
   `~/.vibe/logs/session/`, logs `~/.vibe/logs/vibe.log` (+ `vibe-rs.log`), ACP transcript only
   if `VIBE_ACP_LOGGING_ENABLED=1` at `~/.vibe/logs/acp/messages.jsonl` (T01 sec. 3, 11).
   We NEVER write our own conversation DB and never write to `~/.vibe`; resume via
   session/list + session/load and let vibe replay history (T01 sec. 11, 14.9).
6. stdout is JSON-RPC NDJSON only, even when piped (no TTY check; Zed/JetBrains/Xcode spawn it
   this way); all logs to files, diagnostics to stderr. Treat non-JSON stdout as a fatal protocol
   error; drain stderr separately, never parse it. Lines can be multi-MB (base64 images; SDK
   buffer 50 MB) (T01 sec. 3; T03 sec. 5.11).
7. Spawn `vibe-acp` with no args (only `-v/--version` and `--setup` exist, entrypoint.py:42-49),
   cwd = project dir, stdio pipes, no PTY. Shutdown: close stdin (reliable cross-platform signal)
   then SIGTERM; vibe-acp exits when its client stops it (CHANGELOG 3.0.3; entrypoint.py:81-143;
   T01 sec. 2, 10, 15.14). Env: inherit, overlay only explicitly configured vars.
8. Project config `<cwd>/.vibe/config.toml` loads only for TRUSTED cwd
   (`~/.vibe/trusted_folders.toml`); surface trust via ext `_/trust/status` | `_/trust/decision`
   (agent.py:1243), never edit the toml ourselves (T01 sec. 5, 14.8, 15.11).
9. session ids come from vibe: list returns stored ids, load/resume use the STORED id as the ACP
   session id (agent.py:647); never mint our own ids for load (T01 sec. 15.12).
10. Without fs.*/terminal caps, shell runs inside the harness, not via terminal/* - do not
    assume terminal/* is used for bash (agent.py:686-710; T01 sec. 15.7).

## 6. Compatibility problems list

- P1. protocolVersion: vibe ignores our requested version and always answers 1 (agent.py:485,532);
  send 1; if any agent answers 2 (v2 Preview), close per spec. Never send 2 (T01 sec. 15.1; T02 sec. 9.3; T03 sec. 5.5).
- P2. Unstable surface enabled agent-side (`use_unstable_protocol=True`, agent.py:1839-1845):
  session/resume, session/fork, PromptResponse.usage, elicitation, plan capability may change
  between vibe releases; gate on agentCapabilities and tolerate absence (T01 sec. 15.2).
- P3. session/load full-history replay burst before the response (agent.py:590-592, 663-669);
  buffer it, dedupe by message ids (T01 sec. 15.3).
- P4. session/list ignores cursor (agent.py:1055) - no pagination, unbounded response (T01 sec. 15.4; T03 sec. 5.4).
- P5. Permission option ids vary per call (4 base + 4 path-scoped variants, utils.py:30-121);
  render dynamically; cancelled outcome = DENY (agent.py:924). Other agents (opencode) offer
  exactly 3 options - never hardcode ids (T03 sec. 5.2).
- P6. Error-code drift on unknown session: spec says -32002 (and SDK maps -32002 on close/delete
  to success), but vibe returns **-32602** "Session not found: <id>" on session/load
  (agent.py:637-640; exceptions.py:78-84). Handle BOTH codes for unknown sessions (T01 sec. 10).
- P7. Auth error code drift: spec/vibe use -32000; some community agents use -32001 or only a
  message - sniff both code and message text ("auth_required"/"auth required"/"Missing API key")
  (T03 sec. 5.1; T01 sec. 4).
- P8. Without `elicitation.form`, vibe disables interactive user-input tools for the session
  (agent.py:613-617) - advertise the cap only if we truly render forms (T01 sec. 15.6).
- P9. Closed SessionUpdate union in SDK v1 stable: unknown update variants are dropped (logged) by
  the SDK router, not delivered to wildcard handlers; unknown notification METHODS do reach `"*"`.
  Our audit-list fallback must therefore live in the state-store default branch, and raw unknown
  update payloads are unreachable in v1 (requires v2/unstable UnknownVariant or a transport tap -
  out of scope) (T02 sec. 8; T03 sec. 5.6).
- P10. Auth is not enforced at initialize: unauthenticated clients get authMethods and learn about
  the missing key only at session/new/prompt via -32000 - handle both paths (T01 sec. 15.9).
- P11. stdout purity + multi-MB lines: base64 images, SDK 50 MB buffer; non-JSON stdout is fatal;
  stderr is diagnostics only; startup failure exits 1 with `Error:` on stderr before any protocol
  (entrypoint.py:138-143) (T01 sec. 3, 15.8; T03 sec. 5.11).
- P12. Project config only for trusted cwd (trusted_folders.toml); fresh project dir = user-level
  config only until trusted - use `_/trust/decision` (T01 sec. 15.11).
- P13. Env precedence: our child env overrides the user's `~/.vibe/.env` (vibe_schema.py:208-209) -
  forward only explicitly configured vars, never inject keys (T01 sec. 15.13; T03 sec. 5.12).
- P14. Turn completion: robust signal is the session/prompt response stopReason, not drain
  heuristics; vibe turn failures arrive as JSON-RPC errors -31001..-31008 / -32000, not as stop
  reasons (T01 sec. 8; T03 sec. 5.3).
- P15. Process-tree orphans: escalate stdin EOF -> SIGTERM -> SIGKILL with bounded waits, kill by
  PID/process group, never by name; cap post-exit pipe drain (~250 ms) (T03 sec. 5.10; T01 sec. 14.1).
- P16. `vibe-acp --version` exists but `vibe acp --help` does not (separate binary, no acp
  subcommand) - do not probe/document `vibe acp` (entrypoint.py:44-46; T01 sec. 15.10).
- P17. vibe-acp not installed on the research machine; all vibe protocol claims are from pinned
  SDK 0.11.0 + vibe 3.1.4 source, no live wire capture (T01 sec. 12, 16).
