# Real-Mistral-Vibe compatibility audit (plan 20261124-real-vibe-audit)

Independent audit. The auditor implemented none of the code under review.
Date: 2026-11-24. Machine: Debian WSL (linux), Node v20.19.2, repo `main` at
a7471ea. Read-only audit except this report; no `src/` or `tests/` changes.

Scope rules honored: NO model inference was performed or repeated. The only
live harness contact was the non-billable `initialize` handshake via
`node dist/cli/main.js --check`. The installed harness source was read at
`~/.local/share/uv/tools/mistral-vibe/lib/python3.14/site-packages/vibe/`
(`vibe-acp 3.1.2`, Python ACP SDK `acp/`); no credential or config material
under `~/.vibe` was read. All output below is ASCII.

Verdict: **compatible-with-gaps** (see Executive summary; both defects this
audit raised are fixed - D1 in d504ff9 and verified live, F3 in d18b70b). All
four live phases of plan 20261124-live-verification have run against the real
harness, phase 4 included, on native Windows (2026-11-24). No live phase is
pending.

## 1. Executive summary

- The client interoperates with the real `vibe-acp` 3.1.2 at ACP v1: the
  `initialize` handshake succeeds against the real binary (`--check` exit 0,
  section 3), and the user separately verified on Debian WSL AND native
  Windows that `session/new`, `session/prompt` succeed and a real model
  response streams and completes with the exact requested text (section 2).
  Those live prompt tests were NOT re-run by this audit.
- All npm gates pass on the committed tree (section 3.1 and section 12.5; this
  is the authoritative count): build, typecheck, lint, unit 247/247 (16 files),
  integration 38/38 (5 files), audit:mandate clean (97 files, 732,105 bytes).
- Static comparison of the client against vibe 3.1.2's installed source found
  no blocking protocol incompatibility. One low-severity real-behavior
  discrepancy was found and is fixed: D1, `session/close` of an
  agent-forgotten session returns -32602 from vibe, which the client used to
  treat as an error; it is now idempotent success (commit d504ff9, verified
  live in phase 1 step 6). Documented-behavior gaps (D2-D5, section 10) remain
  as notes, not defects.
- Section 12 records the live verification: 4 of 4 phases executed against the
  real harness (phase 4 on native Windows, 2026-11-24), two of them billable
  turns. Lifecycle, prompt streaming, tool_call diff rendering, permissions and
  win32 orphan prevention are Verified against real Vibe. No phase is pending.
- The ACP fs/terminal reverse-request surface remains unexercised by the real
  harness: vibe 3.1.2 local mode never sends `fs/*` or `terminal/*` (finding
  F2), so those handlers rest on the fake agent plus source reading.
  Classification matrix in section 6, live matrix in section 12.4.

## 2. Confirmed WSL + Windows results (user-tested; not re-run)

Verified facts supplied by the user, recorded here as baseline (not re-run):
Debian WSL and native Windows, `vibe-acp` 3.1.2, ACP v1: `initialize`,
`session/new`, `session/prompt` all succeeded on both platforms; a real model
response streamed and completed with the exact requested text on both. The
Windows TUI symptoms of 20261124 (Ctrl+Enter folded to bare Enter on legacy
conhost; frame duplication on VT-less consoles) are fixed by commit 06a4634
and confirmed resolved by the user on native Windows.

## 3. Gates and live handshake (run by this audit, 2026-11-24)

### 3.1 npm gates (serial, from repo root, committed tree)

Run on the final committed tree; section 1 is the authoritative summary and
section 12.5 the post-fix run.

| Gate | Command | Exit | Result |
|---|---|---|---|
| build | `npm run build` | 0 | tsc -p tsconfig.build.json, clean emit |
| typecheck | `npm run typecheck` | 0 | strict, zero errors |
| lint | `npm run lint` | 0 | eslint ., zero problems |
| unit | `npm run unit` | 0 | 16 files, 247 tests passed, 0 failed |
| integration | `npm run integration` | 0 | 5 files, 38 tests passed, 0 failed |
| mandate audit | `npm run audit:mandate` | 0 | "mandate audit clean: 97 file(s), 732105 bytes scanned; dependency allowlist, ESM, engines.node >= 20 and package-lock.json verified" |

### 3.2 Non-billable live handshake against real vibe-acp 3.1.2

`node dist/cli/main.js --check` (initialize only; never sends session/new,
session/prompt or authenticate; asserted by tests/integration/cli.test.ts via
the fake-agent request log):

```
platform: linux
project: /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client
executable: /home/vlad/.local/bin/vibe-acp
discoverySource: known-location
protocolVersion: 1
agentInfo.name: @mistralai/mistral-vibe
agentInfo.version: 3.1.2
agentInfo.title: Mistral Vibe
agentCapabilities: {"loadSession":true,"promptCapabilities":{"image":true,"audio":false,"embeddedContext":true},"sessionCapabilities":{"list":{},"fork":{},"close":{}}}
clientCapabilities: {"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}
supportedFeatures: prompt.embeddedContext, prompt.image, session.close, session.list, session.load
authMethods: browser-auth (reported only; --check does not authenticate)
result: ok
```

Exit code 0, no orphan process (matches docs/research/vibe-check-output.md).
This matches vibe 3.1.2 source exactly: `vibe/acp/agent.py:517-536`
(`load_session=True`, `session_capabilities={close,list,fork}` as objects,
`protocol_version=PROTOCOL_VERSION` always 1 after `del protocol_version` at
agent.py:482).

## 4. ACP compatibility findings

### 4.1 Session lifecycle

Legend: RV = verified against real Vibe by the user; FA = tested only against
the fake agent; IT = implemented but not adequately tested against real Vibe;
NI = not implemented.

| Method | Class | Evidence |
|---|---|---|
| initialize | RV | `--check` exit 0 above; vibe ignores the requested version and always answers 1 (agent.py:482,529); client sends 1 and accepts only 1, else closes with ProtocolError (`src/acp/client.ts:285-302`). Match. |
| session/new | RV | User-verified on WSL+Windows. Client sends absolute realpath cwd + `mcpServers: []` (`src/session/manager.ts:156-166`); vibe requires cwd, accepts mcpServers/additionalDirectories (agent.py:545-567); unauthenticated -> -32000 "Missing API key" (agent.py:628-633, exceptions.py:58-66) which the client maps to AuthError with the official-setup hint and never reads credentials (`manager.ts:497-524`, `client.ts:633-654`, `isAuthFailure` manager.ts:564-569). |
| session/prompt | RV | User-verified streaming + completion on both platforms. One prompt at a time, text block only (`manager.ts:192-249`). vibe stopReasons: end_turn / cancelled / max_tokens / max_turn_requests (agent.py:869,874,890,897; `_early_stop_reason` agent.py:295-305); refusal arrives as error -31005, not a stopReason (exceptions.py:115-138). Client's `normalizeStopReason` maps any unknown value to end_turn (`manager.ts:576-580`) and surfaces -31001..-31008 as typed protocol errors (`manager.ts:505-514`). vibe also sends the unstable `usage` field on PromptResponse (agent.py:869,874,890,898); the TS SDK prompt spec has no response validator so it passes through, and the client reads it defensively (`manager.ts:588-612`). |
| session/cancel | FA (+RV for prompt cancel indirectly) | Client sends the notification and settles the pending prompt locally as "cancelled" after 5 s even if the agent never answers, and answers all pending permissions `cancelled` via cancel hooks (`manager.ts:256-279`, `app.ts:455-459`). vibe resolves a cancelled turn with stopReason "cancelled" (agent.py:860-869) and `cancel()` on an unknown session raises -32602 (agent.py:997-1003, 1833-1836). Fake-agent cancel scenario: tests/integration/e2e.test.ts:521-544. Not separately live-tested against real vibe; low risk because the local 5 s settle makes the client never hang. |
| session/load | FA / IT | Gated on advertised `loadSession` (`manager.ts:308`), which real vibe 3.1.2 advertises (agent.py:519, confirmed by --check). Replayed updates are routed to `loadingSessionId` before the response (`manager.ts:322,469-479`), matching vibe's replay-then-respond (agent.py:587-596). Unknown id -> -32602 SessionError (`manager.ts:505-509`; vibe raises SessionNotFoundError = -32602, exceptions.py:85-91, agent.py:634-637). Not live-tested vs real vibe (needs an authenticated session; no model call is involved, so it is a candidate NON-billable live test, section 9). |
| session/list | FA / IT | Gated on `sessionCapabilities.list` (`manager.ts:282-301`); real vibe advertises it and ignores `cursor` (agent.py:1049-1068, `del cursor` at 1052); client follows `nextCursor` opaquely and vibe never returns one. Not live-tested vs real vibe; non-billable live test candidate. |
| session/close | FA / IT | Gated on `sessionCapabilities.close` (`manager.ts:353-382`); real vibe advertises it. D1 resolved (d504ff9): vibe signals an unknown session with -32602, and `isSessionNotFound` now accepts both -32002 and -32602 (`manager.ts:584-589`), so re-close is idempotent success; verified live in phase 1 step 6. |
| session/resume, session/fork, _/session/delete, set_session_mode, set_config_option | NI | Deliberately not implemented (docs/acp-compatibility.md:36-41). vibe 3.1.2 serves resume/fork/delete/setMode/setConfigOption under `use_unstable_protocol=True` (agent.py:1852, 1071-1174, 1228-1236); the client never calls them, and unknown agent->client requests get -32601 (`client.ts:470-476`). `session.resume`/`session.delete` are recorded in the feature ledger but unused (`client.ts:707,709`) - acceptable, documented. |

State transitions and cleanup: single active session enforced (`manager.ts:148-155`);
stale-id guard `assertSessionId` (manager.ts:487-495); foreign-session updates
are dropped and logged (manager.ts:469-479); shutdown is memoized and runs
cancel -> close (if advertised) -> unsubscribe -> client close
(`manager.ts:385-422`); app teardown adds permissions cancel-all -> session
shutdown -> process shutdown ladder -> killAllSync fallback (`app.ts:353-407`,
`process/manager.ts:239-257`, `process/handle.ts:278-340`: stdin EOF -> group
SIGTERM -> group SIGKILL -> orphan sweep).

### 4.2 Streaming / notifications

SDK v1 `SessionUpdate` is a CLOSED 19-variant union
(`node_modules/@agentclientprotocol/sdk/dist/v1/schema/zod.gen.js:1673-1740`).
An unknown `sessionUpdate` tag fails `zSessionNotification.parse` inside the
SDK's SessionUpdateRouter (`dist/v1/bindings.js:623-651`), is caught in
`processIncomingMessage` (`dist/core/jsonrpc.js:735-772`) and dropped with a
stderr log; the connection stays alive. Our reducer's `default` branch
(`src/state/reducer.ts:1048-1053`) therefore only fires for runtime-unknown
tags that bypass the SDK (e.g. via `store.applyNotification`), and records them
in `unknownUpdates` without throwing; the store additionally converts any
reducer throw into an error segment (`src/state/store.ts:113-123`). Never-throw
tolerance: confirmed.

Variants vibe 3.1.2 actually emits (installed source, vibe/acp/):
user_message_chunk + agent_message_chunk (session_updates.py:302-309),
agent_thought_chunk (319-325), tool_call (335-347), tool_call_update
(370-390, content arrays incl. diff and terminal refs), plan from
TodoEffectDetail (747-751), session_info_update (814-818), usage_update
(agent.py:1796-1816, sent on new/load and per StatsUpdated/TurnCompleted,
agent.py:561,730,764,866,872,887), available_commands_update
(commands/controller.py:70-88, sent after a delay on session start,
agent.py:1820-1822), config_option_update (agent.py:1824-1831). That is 9 of
the 19 variants. NOT emitted by 3.1.2 over ACP: notice (PublicNoticeEntry is
dropped except title updates, session_updates.py:129-135,152-153,177-181),
compaction_update/compaction_summary_chunk, subagent_update,
session_message(_chunk), current_mode_update, plan_update/plan_removed. The
user observed text + context usage live, consistent with this list. The
reducer handles all 19 explicitly (`reducer.ts:987-1047`), so future/emitted
variants render and unknown ones are audited - correct by design.

Usage upsert fix (commit 6d7f66c): `usage_update` and a notice titled
"Context usage" both upsert the single ephemeral segment id `usage:current`
(`reducer.ts:55-56,834-860,869-883`), and `ViewState.usage` is set
(`reducer.ts:854`), so vibe's repeated per-turn usage reports render as one
line by design. Test coverage: tests/unit/debug-20261124-state.test.ts
(5 usage tests + unknown-variant test, all passing in the 247-test unit suite). Residual
risk (low): the "Context usage" notice path is defensive - vibe 3.1.2 emits no
`notice` updates at all (see above), so only `usage_update` dedup is
exercised in practice; a hypothetical future notice with that exact title but
unrelated content would be collapsed into the usage slot. Cosmetic only: a
late usage_update after turn finalization opens a new tail containing just the
usage segment.

`_`-prefixed extension methods: vibe 3.1.2 runs with
`use_unstable_protocol=True` (agent.py:1852) and sends `_/session/retrying`
(agent.py:766-774) and `_/config/changed` (agent.py:412-416); the Python SDK
prepends `_` on the wire (`acp/client/connection.py:272-274`), and routes
incoming `_`-methods to ext handlers (acp/router.py:166-179). On our client
these arrive as unknown notification METHODS, reach the wildcard
`onNotification("*")` (`src/acp/client.ts:458-468`), are logged as "unknown
agent notification" and surfaced via `onUnknownNotification`; they are NOT
recorded in `state.unknownUpdates` in production because `store.applyNotification`
has no production caller and no app subscriber registers
`onUnknownNotification`. Acceptable, but flag as D2: documented as "logged and
ignored" (docs/acp-compatibility.md:66) yet not audited in the store.

### 4.3 Filesystem (src/acp/fs.ts + path-guard.ts)

Verification level: FA + source comparison; not live-triggered against real
vibe (a real fs read requires a billable tool-calling prompt).

- vibe call sites: tool_io.py:36-45 (read) and 47-55 (write) forward
  `params.path` verbatim to `fs/read_text_file` / `fs/write_text_file`. The
  harness tool schemas demand ABSOLUTE paths
  (vibe/core/tools/builtins/read_file.py:18, write_file.py:15-16) and tool
  locations are resolved absolute (session_updates.py:612-613). So vibe sends
  absolute paths; the CRITICAL relative-path question is nonetheless answered:
  the jail resolves any requested path with `resolve(root, requestedPath)`
  (path-guard.ts:146), i.e. relative paths resolve against the realpath'd
  session root, never against the client process cwd; absolute paths pass
  through `resolve` unchanged. Both are then contained lexically
  (`isPathInside`, path-guard.ts:91-101, case-folded on win32/darwin) and
  re-checked after `realpath`, so symlink escapes are rejected with -32602
  (path-guard.ts:151-160; write targets via real parent, 172-181). NUL and
  empty paths rejected (140-142). Caps: 1 MiB read / 5 MiB write (fs.ts:29-30,
  enforced 85-90, 96-101); directories rejected; writes never create
  directories. Error code -32602 matches vibe's INVALID_PARAMS
  (exceptions.py:37).
- Tests: tests/unit/acp-path-guard.test.ts (11, incl. symlink escape and
  win32 case-folding); tests/integration/acp.test.ts and e2e.test.ts:468-490
  (in-root read/write ok; /etc/passwd and `..` traversal denied with -32602,
  conversation stays alive).

### 4.4 Terminal (src/acp/terminal.ts)

Verification level: FA + source comparison; not live-triggered against real
vibe.

- vibe call sites: tool_io.py:57-86 create (forwards command, args, env,
  cwd, output_byte_limit; also emits a tool_call_update with a terminal ref,
  76-85), 88-96 wait_for_exit (no timeout field in
  ClientToolTerminalWaitResponse params), 98-106 output, 108-112 kill,
  114-117 release. The app-server protocol REQUIRES cwd and
  output_byte_limit > 0 on create (app_server/_connection_protocol.py:151-158).
- Client: argv array with `shell: false` always (terminal.ts:140-145), cwd
  jailed via assertDirectoryInside (125), env = allowlist + agent overrides
  filtered by SENSITIVE_ENV_PATTERN (KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH,
  terminal.ts:39,283-293), no PTY, detached process group on posix
  (148). output honors the agent's outputByteLimit and reports `truncated`
  (208-224) with a 256 KiB internal tail cap at UTF-8 boundaries (36,
  299-307). wait_for_exit resolves once on exit, optional timeoutMs handled
  defensively (226-243). kill = SIGTERM, 500 ms grace, SIGKILL, id stays valid
  (245-250, 93-104). release is idempotent and kills (252-259). releaseAll
  SIGKILLs every live terminal on close and on connection loss
  (261-272; client.ts:558,613). Unknown terminal id -> -32002
  (path-guard.ts:22, terminal.ts:85-91).
- Tests: tests/unit/acp-terminal.test.ts; e2e.test.ts:492-519 (create/output/
  wait/release + kill of `sleep 30`, /proc orphan sweep before and after
  teardown) and the client-crash orphan test e2e.test.ts:598-640 (SIGKILL the
  client; agent exits on stdin EOF).
- Residual note (D5): with no timeout, wait_for_exit waits indefinitely; the
  agent owns process lifetime, and cancel/shutdown paths cover the client
  side.

### 4.5 Permissions + cancellation

Verification level: FA + source comparison; not live-triggered against real
vibe (needs a billable permission-gated tool call).

- vibe 3.1.2 option ids (vibe/acp/utils.py:29-37): allow_once, allow_always,
  allow_always_permanent, reject_once, plus path-scoped
  allow_session_exact / allow_session_directory_recursive /
  allow_permanent_exact / allow_permanent_directory_recursive (built at
  utils.py:45-120, sent from agent.py:912-920). Client classification is
  prefix-based, never an exact-id list (permissions/policy.ts:37-49); reject/
  deny map to wire `cancelled`, which vibe reads as DENY (manager.ts:181-184,
  78-86; agent.py:921 default DENY). Dangerous kinds execute/edit/write/
  delete/move and any session/permanent grant are never auto-approved
  (policy.ts:28-71, manager.ts:252-261); fail-closed with no listener
  (manager.ts:253); 300 s timeout -> cancelled (manager.ts:41,263-278).
- Cancel during prompt: session/cancel notification + local 5 s settle +
  cancel-all pending permissions (manager.ts:256-279, app.ts:455-459); vibe
  resolves the turn "cancelled" (agent.py:860-869). Cancel/shutdown during
  terminal execution: connection-loss and close paths run releaseAll
  (client.ts:558,613). Orphan prevention: e2e client-crash test
  (e2e.test.ts:598-640) plus process-group SIGTERM/SIGKILL ladder and
  `process.on("exit")` killAllSync (manager.ts:239-257, handle.ts:311-322).

## 5. Native Windows section

Independently verified by the user on native Windows (not WSL): vibe-acp 3.1.2,
ACP v1 initialize + session/new + session/prompt succeeded, the real response
streamed and completed, and the 20261124 rendering symptoms (Ctrl+Enter folded
to bare "\r" on legacy conhost; ink redraw appending frames on a VT-less
conhost) are resolved by 06a4634.

Win32 code paths exercised ONLY in simulation (unit tests), i.e. NOT yet
exercised on a real Windows host by this audit:

- Executable discovery: `.exe` suffixing, PATH splitting on `;`, case-insensitive
  env reads, known locations `%LOCALAPPDATA%\Programs\vibe`,
  `%LOCALAPPDATA%\uv\tools\vibe\Scripts`, `%USERPROFILE%\.local\bin`
  (src/process/discovery.ts:149-218; tests/unit/process.test.ts:213-244,
  311). On the user's Windows host discovery succeeded (session worked), so
  at least one real path was hit.
- Tree kill via `taskkill /pid <pid> /T /F` with TerminateProcess fallback
  (src/process/kill.ts:17-19,101-129). Unit tests build the args
  (process.test.ts:660) but real subprocess kill tests are skipped on win32
  (process.test.ts:33). The stdin-EOF orphan guarantee on Windows rests on
  vibe exiting when its stdin pipe closes (the e2e crash test is Linux
  /proc-based, e2e.test.ts:249-267,598-640); vibe installs a SIGTERM handler
  with a bounded close (agent.py:1864-1904).
- VT/ANSI detection and renderer fallback (src/tui/shell/plain.ts:48-58,
  app.ts:259-279) and the Ctrl+S send key (src/tui/types.ts:99-119,
  InputBox.tsx:74): simulated via process.platform/env override
  (tests/unit/debug-20261124-tui.test.tsx:159-164,250-252); the user confirmed
  the fix on the real host, but which console class (Windows Terminal vs
  legacy conhost) was used is not recorded here.
- Case-insensitive path jail and win32 child env allowlist
  (path-guard.ts:65-69,77-85; env.ts:71-87): simulated in
  tests/unit/acp-path-guard.test.ts, process.test.ts.
- releaseAll / killAllSync on win32 during shutdown: not host-verified.

Phase 4 (section 12.1) later ran live on native Windows (2026-11-24, Node
v24.15.0, vibe-acp 3.1.2). It covers stdin-EOF orphan teardown - vibe-acp exits
when its stdin pipe dies - and OS cleanup of vibe's own children, not our
`taskkill /T /F` tree-kill path: the client was killed with `/F` and no `/T`,
so none of the client's guards ran.

## 6. Fake-agent vs real Vibe matrix

Feature | verified vs real Vibe (user) | fake-agent only | implemented, inadequately tested vs real | not implemented
---|---|---|---|---
initialize (v1) | yes (WSL+Win, --check this audit) | yes (cli.test.ts zero-prompt assert) | - | -
session/new | yes (WSL+Win) | yes | - | -
session/prompt + streaming text/usage | yes (WSL+Win; text + context usage observed) | yes (stream scenario) | tool_call/diff/plan/permission paths vs real | -
session/cancel | partially (user prompt flows) | yes (e2e cancel) | cancel vs real mid-tool | -
session/load | no | yes (fake replay) | gated on loadSession, matches vibe agent.py:570-596 | -
session/list | no | yes | cursor ignored by vibe (agent.py:1052) | -
session/close | no | yes | D1 resolved (d504ff9): -32602 and -32002 both treated as idempotent success | -
session/resume, fork, _/session/delete, set_session_mode, set_config_option | no | no | - | yes (deliberate)
fs/read_text_file, write_text_file | no | yes (fs, fs-escape e2e + unit) | jail matches vibe absolute-path behavior | -
terminal create/output/wait/kill/release | no | yes (terminal e2e + orphan sweep) | outputByteLimit honored; vibe always sends one | -
session/request_permission | no | yes (allow/reject/timeout/cancel-all) | option-id set matches utils.py:29-37; cancelled=deny matches agent.py:921 | -
elicitation/create | no | defensive -32602 | not advertised -> vibe disables user-input tools (agent.py:677-681) | renderer NI
auth (-32000 "Missing API key") | no (not triggered) | yes (auth-required e2e, decoy credential never surfaced) | mapping matches exceptions.py:58-66 | -
error codes -31001..-31008 | no | yes (-31001 default, --error-code) | vibe set = exceptions.py:41-48; client surfaces all as protocol AppError | -
unknown update tag / unknown notification | no | yes (unknown-update scenario) | SDK drops unknown tags (zod.gen.js:1673-1740), wildcard logs `_`-methods | -
initialize agentCapabilities object form ({} vs true) | yes (--check: {"list":{},...}) | yes (fake mirrors it, fake-agent.mjs:241-245) | deriveSupported reads truthiness (client.ts:705-709) | -

Discrepancies between fake-agent assumptions and real vibe 3.1.2 (all
tolerated by the client):

1. Unknown session on prompt: fake uses -32002 (fake-agent.mjs:641); vibe uses
   -32602 SessionNotFoundError (exceptions.py:85-91, agent.py:1833-1836).
   Client maps BOTH to SessionError (manager.ts:505). OK.
2. Unknown session on load: fake -32602 (fake-agent.mjs:596); vibe -32602
   (agent.py:634-637). Match. On close: vibe -32602 (agent.py:1011) while the
   client's idempotent-success check accepted only -32002 (pre-fix
   `isSessionNotFound`) -> was defect D1, fixed in d504ff9: `isSessionNotFound`
   accepts -32602 too (manager.ts:584-589), verified live in phase 1 step 6.
3. Unsupported load/list: fake answers -32601 (fake-agent.mjs:592,616); real
   vibe always advertises and implements them, so the client's capability
   gate is what matters. OK.
4. Auth error: fake -32000 "Missing API key for test provider." (line 580);
   vibe -32000 "Missing API key for <provider> provider." (exceptions.py:66).
   Client matches code -32000/-32001 and message regex
   (manager.ts:564-569, client.ts:640-651). Match.
5. session/list cursor: vibe ignores it (agent.py:1052); fake ignores it too.
   Match.
6. initialize protocolVersion: vibe always answers 1 (agent.py:482,529); fake
   answers PROTOCOL_VERSION=1. Client accepts only 1 (client.ts:295-302).
   Match.
7. stopReason values: vibe's set = {end_turn, max_tokens, max_turn_requests,
   cancelled} on the wire plus refusal as error -31005; fake uses
   end_turn/cancelled/refusal as stopReason. Client normalizes unknown to
   end_turn and surfaces -31005 as an error. Tolerated.
8. Notification shapes: vibe emits the 9 variants listed in 4.2; the fake's
   stream scenario covers thought/text/tool_call/tool_call_update(diff)/plan;
   the fake does NOT emit usage_update/available_commands_update/
   config_option_update/session_info_update in its scenarios (only unit
   tests cover usage). Gap in fake coverage, not in the client.

## 7. Security observations (grep + code evidence)

- No network server: zero matches for `node:http|https|net|tls`, `createServer`,
  `.listen(` in src/ (enforced by scripts/audit-mandate.mjs:59-66 and eslint);
  audit:mandate clean (97 files).
- No shell-string execution: zero `exec(`/`execSync`/`execFile` child_process
  calls in src/ (only regex `.exec(` in src/process/stderr.ts:32,37); every
  spawn is `spawn(exe, argvArray, { shell: false })` (process/manager.ts:123-133,
  acp/terminal.ts:140-149, process/kill.ts:41-44,110-113).
- No Mistral API/SDK: zero `@mistralai`, `api.mistral.ai`, `MISTRAL_API_KEY`
  in src/ (audit-mandate.mjs:33-36; eslint.config.mjs:55,85).
- Credential isolation: client refuses any config/log dir inside
  `<home>/.vibe` (src/config/paths.ts:142-161); zero keyring/keytar/libsecret/
  secret-tool/.env reads (audit-mandate.mjs:37-43); decoy `~/.vibe/.env`
  fixture in tests/integration/e2e.test.ts:698-703 is annotated
  `audit-mandate:allow` and asserted never opened/never leaked (e2e.test.ts:716-717).
- Child env allowlist: POSIX_KEYS/WINDOWS_KEYS only (src/process/env.ts:13-50);
  terminal env overrides additionally filtered by SENSITIVE_ENV_PATTERN
  (src/acp/terminal.ts:39,283-293).
- Path jail: realpath'd roots (path-guard.ts:49-70), per-request lexical +
  realpath containment, symlink escape -> -32602 (135-181), size caps
  (fs.ts:29-30), terminal cwd must be an existing in-jail directory
  (terminal.ts:125).
- Subprocess cleanup: stdin EOF first, then group SIGTERM/SIGKILL, orphan
  sweep, `process.on("exit")` killAllSync (handle.ts:278-340, manager.ts:239-257);
  posix process-group kill with pid fallback, win32 `taskkill /T /F`
  (kill.ts:22-99); releaseAll on close and connection loss (client.ts:558,613);
  e2e client-crash orphan test (e2e.test.ts:598-640).
- Redaction: every log record passes SecretRedactor (src/logging/redact.ts:22-96:
  Bearer/Authorization, key=value secrets, sk- keys, 32+ hex, env-named fields);
  logs go to the isolated config dir only, never stdout (AGENTS.md; logger in
  src/logging). The SDK writes one console.error line to STDERR for a dropped
  unknown update (dist/core/jsonrpc.js:764-771) - stdout stays pure JSON-RPC.
- Agent text is treated as untrusted for rendering (sanitize.ts) and never as
  shell syntax.
- Boundary of the path jail: it constrains only operations routed through ACP
  reverse requests. In vibe 3.1.2 local mode the agent executes its own builtin
  tools inside the Vibe process (finding F2), so the jail does not constrain
  those actions; the control point is vibe's own permission system, which this
  client surfaces interactively. Full statement:
  `SECURITY.md` section "Security boundary: agent-side tool execution (Vibe
  local mode)".

## 8. Remaining risks

1. Reverse-request surface (fs/terminal/permissions) never exercised against
   the real harness; only fake-agent + vibe source reading. The highest-value
   live gap is a real tool_call with edit + path-scoped permission options +
   a terminal command in one turn.
2. D1 close-error drift (section 10): RESOLVED in d504ff9 and verified live in
   phase 1 step 6; retained here only as history. No open client defect remains
   from the static comparison.
3. D2: `_/session/retrying` and `_/config/changed` are logged but not audited
   in the store; a future vibe retry storm would be invisible in the UI.
4. win32-only paths remain partly simulated: phase 4 verified stdin-EOF orphan
   teardown and OS child cleanup on a real Windows host (section 12.1), but the
   `taskkill /T /F` tree kill, the conhost plain-renderer path and
   releaseAll/killAllSync on win32 are still unit-simulated only, because phase
   4 killed the client without `/T` and without its exit guards.
5. session/load replay burst vs real vibe is untested live; routing is
   designed for it (loadingSessionId) and fake-tested.
6. vibe runs `use_unstable_protocol=True`; any future unstable variant is
   dropped safely by the closed SDK union (section 4.2) but invisible except
   in logs.
7. wait_for_exit without timeout can wait forever if the agent never kills
   the process; mitigated by cancel/shutdown/releaseAll.

## 9. Recommended live tests (NOT executed; billable marked)

Non-billable (no model call; initialize/session bookkeeping only):

1. `node dist/cli/main.js --check` (already run by this audit; rerun on Windows
   host) - handshake, capability ledger, no orphan.
2. Scripted client driving AcpClient directly (no prompt): session/new ->
   session/list -> session/load <id from list> -> session/close <id> ->
   close again (expect -32602 the second time; D1 fix, executed as phase 1
   step 6, commit d504ff9) -> session/cancel
   on the closed id (expect -32602). Asserts available_commands_update /
   config_option_update / usage_update arrive on session/new (agent.py:561,
   656,1820-1822,1824-1831).
Billable (require a model turn; run with explicit authorization):
3. One prompt that triggers an edit tool_call -> request_permission with
   path-scoped options (utils.py:59-100) -> answer allow_once; assert the
   tool_call_update diff content renders and the file write lands in-jail.
4. One prompt that triggers terminal create -> output -> wait_for_exit ->
   kill -> release (tool_io.py:57-117); assert outputByteLimit truncation.
5. Cancel mid-tool: start a long-running terminal tool call, send
   session/cancel, assert prompt resolves "cancelled" and pending permissions
   are answered cancelled (agent.py:860-869).
6. Multi-turn session, then session/load to replay history; assert one
   conversation, no duplicated segments.
7. On Windows host: start a long-running terminal, SIGKILL the client,
   assert the terminal child dies (taskkill /T /F path) - win32 orphan test.
   DONE as phase 4 (section 12.1), with one deviation: the client was killed
   with `taskkill /F` without `/T`, so the assertion covers vibe's stdin-EOF
   exit and OS cleanup, not our tree-kill path.
8. Under a forced rate limit, observe `_/session/retrying` and confirm it is
   logged, not fatal (D2).

## 10. Defects and fixes

Resolution status (as of 2026-11-24):

- D1: RESOLVED (commit d504ff9); verified live in phase 1 step 6.
- F3: RESOLVED (commit d18b70b); covered by unit and session regression tests,
  live re-run pending a billable run (section 12.6).
- F1, F2: live findings about vibe 3.1.2 behavior; documented, not defects.
- D2-D5: informational notes, no code defect.

- D1 (low, real-vs-client contract drift) - RESOLVED in d504ff9, verified live
  in phase 1 step 6: `SessionManager.close()` used to treat only -32002 as
  "agent already forgot the session" (pre-fix `isSessionNotFound`), but
  vibe 3.1.2 raises SessionNotFoundError = **-32602** for close of an unknown
  session (`vibe/acp/agent.py:1006-1012`, `vibe/acp/exceptions.py:85-91`). Root
  cause: the idempotency check was written for the spec's -32002 while vibe uses
  -32602 for both load and close (already documented for load in
  docs/acp-compatibility.md:94, not for close). Fix: `isSessionNotFound` now
  accepts -32002 or -32602 (`manager.ts:584-589`), so `close()` resolves and
  clears the session while load of an unknown id still rejects with
  SessionError. Coverage: fake agent answers -32602 on session/close of an
  unknown id (tests/integration/session.test.ts, tests/unit/session.test.ts).
  Live evidence: `live-phase1.json` closeAgain block - raw close -32602,
  `SessionManager.close` resolved, active session cleared.
- D2 (info): `_`-prefixed extension notifications (`_/session/retrying`,
  `_/config/changed`) reach only the wildcard logger
  (`src/acp/client.ts:458-468`); `store.applyNotification` has no production
  caller and `onUnknownNotification` has no app subscriber, so they are not
  recorded in `unknownUpdates`. Documented as "logged and ignored"; recommend
  either wiring `applyNotification` into app.ts or amending
  docs/acp-compatibility.md:66 to state store-level auditing is not done.
  No code defect.
- D3 (info): fake-agent error-code drift vs vibe 3.1.2 (fake -32002 on unknown
  prompt session vs vibe -32602; fake -32601 on unsupported load/list vs vibe
  always supporting them). Client tolerates both (manager.ts:505). No action.
- D4 (info): vibe 3.1.2 emits only 9 of the 19 SDK variants and never a
  `notice`; the "Context usage" notice->upsert mapping (reducer.ts:869-883)
  is defensive. The operative dedup is usage_update -> `usage:current`,
  covered by tests/unit/debug-20261124-state.test.ts. No action.
- D5 (info): `wait_for_exit` without a timeout waits indefinitely
  (terminal.ts:239-241); vibe's wait params carry no timeout
  (tool_io.py:88-96). Covered by cancel/shutdown/releaseAll; noted as residual
  risk 7.

No blocking defects found. Nothing in src/ or tests/ was modified by this
audit.

## 11. Evidence index (vibe 3.1.2 installed source)

Root: `~/.local/share/uv/tools/mistral-vibe/lib/python3.14/site-packages/`.
`vibe/acp/agent.py` (initialize 475-536, new 545-567, load 570-596, prompt
810-900, cancel 997-1003, close 1006-1012, list 1049-1068, setMode/setConfigOption
1071-1117, fork 1120-1150, resume 1153-1174, ext_method 1177+, voice 1264-1317,
usage 1778-1818, ext notifications 406-416/766-774, serve
`use_unstable_protocol=True` 1849-1855); `vibe/acp/session_updates.py` (variant
emitters 125-335, tool content/diff/terminal 350-495, plan 729-751,
session_info_update 814-818, notice dropping 129-181); `vibe/acp/utils.py`
(ToolOption 29-37, build_permission_options 45-120); `vibe/acp/tool_io.py`
(fs 36-55, terminal 57-117); `vibe/acp/exceptions.py` (codes 34-48,
SessionNotFoundError -32602 85-91, UnauthenticatedError -32000 58-66);
`vibe/app_server/_connection_protocol.py` (client tool params 134-158);
`vibe/core/tools/builtins/read_file.py:18`, `write_file.py:15-16` (absolute-path
tool schema); `acp/client/connection.py:272-274` (`_` wire prefix),
`acp/router.py:166-179`; `acp/core.py:44` use_unstable_protocol.

## 12. Phase 2 live verification results (2026-11-24, vibe-acp 3.1.2, Debian WSL; phase 4 also on native Windows; Windows prompt path verified by user earlier)

The heading keeps the plan's name (plan 20261124-live-verification, the "Phase 2"
work stream of this audit); the section reports all four harness phases. Runner:
`node tests/live/live-verify.mjs --phase <N>` (commit 37e523b), which composes
the production modules (`ProcessManager`, `AcpClient`, `SessionManager`,
`StateStore`, `PermissionManager`) against the real harness. Evidence:
`docs/review/live-phase1.json` to `live-phase4.json`. Phases 2 and 3 were
authorized for exactly one prompt each and were not re-run. Phase 4 was re-run
once on native Windows on 2026-11-24 after the runner fix in bc9e7ab; the
committed `live-phase4.json` is that run. The harness spawns
`vibe-acp` with the production env allowlist and relies on the harness's own
login, so no credential is read. Verdict for the exercised paths: compatible.
Two live defects were found and fixed (D1 close idempotency, d504ff9, verified
live in phase 1; F3 post-cancel tail, d18b70b); section 12.6 lists what remains
unverified.

### 12.1 Per-phase results

| Phase | Billable | Result | Classification | Evidence |
|---|---|---|---|---|
| 1 lifecycle | no | PASS, every asserted step | Verified against real Vibe | live-phase1.json |
| 2 edit + command, one prompt | yes, authorized | PASS after step 4 rescored informational (F2) | Verified against real Vibe; ACP fs/terminal reverse path not exercised | live-phase2.json |
| 3 cancel mid-tool, one prompt | yes, authorized | FAILED then FIXED (F3); all other steps pass | Failed-then-fixed | live-phase3.json, commit d18b70b |
| 4 Windows process cleanup | yes by design | PASS on win32 (2026-11-24) | Verified against real Vibe (win32); our `taskkill /T /F` path not exercised | live-phase4.json |

Phase 1 (non-billable, live PASS; two prompts are guarded off in this phase):
discovery found `/home/vlad/.local/bin/vibe-acp` via `known-location`;
`initialize` answered protocol version 1 as `@mistralai/mistral-vibe` 3.1.2
with `loadSession` and `sessionCapabilities {list, fork, close}`; `session/new`
opened `c7e6b401-e076-636a-24f8-e71b927c5b3f` in a temp cwd with 4 modes and 3
config options; `session/list` round-tripped through the capability gate (8
saved sessions, all mapped to `SessionSummary`, `nextCursor` null) but did not
contain the new session (F1); `session/load` replayed 2 updates
(`usage_update` 1, `available_commands_update` 1) and both were routed into the
store before the response; `session/close` cleared the active session; a second
close got raw `-32602 "Session not found"` and `SessionManager.close` still
resolved (D1 fix, commit d504ff9, verified live); `session/cancel` on the closed
id is a notification (no JSON-RPC response defined), vibe logged
`SessionNotFound` on stderr and the connection stayed usable (`session/list`
probe succeeded after it); shutdown ran permissions -> session -> process with
pid 254450 exiting on SIGTERM, `alive=false`, `liveCount=0`, zero orphans.
`usage_update` fired without any prompt; `config_option_update` was not observed
non-billably (see F1).

Phase 2 (billable, one prompt, authorized): stop reason `end_turn` after 8,752
ms (36,519 input / 342 output / 36,861 total tokens); one `tool_call_update`
diff for `.../hello.txt` `hello world` -> `goodbye world` rendered and the file
on disk read `goodbye world\n`; one `session/request_permission` (kind `other`,
classified dangerous) offered exactly vibe's ids `allow_once`, `allow_always`,
`allow_always_permanent`, `reject_once` and was answered `allow_once`; no
permission was left pending; shutdown left no `vibe-acp` (pid 254631) or
terminal child. F2: the ACP reverse fs/terminal path was not used - `fsWrites=[]`
and `terminalCreates=0` even though the model edited the file and ran the
command - because vibe 3.1.2 local mode executes tools with its own builtin
tools (`file_system.read_file`, `file_system.edit`, `file_system.bash` per its
session log). `live-phase2.json` is the pre-rescore artefact: it records step 4
as `pass: false` and the phase as `pass: false`; d18b70b made step 4
informational when `acpTerminalUsed=false`, so a rerun now passes. No rerun was
made (quota).

Phase 3 (billable, one prompt, authorized): the cancel was sent 3.1 s in, after
an `execute` tool call was observed in progress (no `terminal/create`, vibe ran
the command locally); the prompt resolved `stopReason=cancelled` in 3.26 s with
no error; no permission was pending at the instant of cancel (the single request
had already been answered `allow_once`) and the cancel hook reported
`allPendingCancelled=true`; `session/cancel` reached the agent mid-tool. The
store check failed: `lastStopReason=cancelled` but `tail=true`, because vibe
kept flushing trailing `session/update` notifications (text, `usage_update`,
`tool_call_update`) after the cancel and each one reopened a streaming tail that
nothing finalized. Fixed in d18b70b: `StateStore.cancel()` closes the turn and
`applyUpdate`/`applyNotification` drop `session/update` payloads until the next
`SessionManager.prompt` calls `StateStore.beginTurn()`; `setSessionInfo` and
`reset` clear the gate (docs/architecture.md section 7.4). Regression tests were
red before and green after in `tests/unit/state.test.ts` (cancelled turn stays
closed, next turn reopens, no double finish) and `tests/unit/session.test.ts`
(late-flushed trailing text is not rendered; late response does not
double-finish). The live re-run was not repeated (quota). Shutdown left no
`vibe-acp` (pid 255149, `liveCount=0`) and no surviving terminal pid; no
terminal pid had been captured because vibe executed locally, so child death
rests on the post-shutdown process sweep, not on a tracked pid.

Phase 4 (billable by design; re-run live on native Windows 2026-11-24, PASS):
the client was killed abruptly with `taskkill /PID <client> /F` and no `/T`, so
none of the client's own exit guards ran; the run records what vibe's stdin-EOF
exit and Windows clean up. Host: Node v24.15.0, vibe-acp 3.1.2; client pid
30712, vibe pid 21756. Step 1 PASS: pid file at `stage=parked`,
`terminalObserved=true`, `acpTerminalObserved=false`, `terminalPid=12532`, two
children - 12532 `conhost.exe` and 788 `python.exe` (the vibe-acp wrapper).
Step 2 PASS: vibe-acp alive before the kill (`true`), gone after it (`false`) -
it detects stdin EOF and exits. Step 3 INFO: 2/2 vibe child processes alive
before, 0 after (both dead; the terminal pid is the conhost child). Step 4 PASS:
`killed=none`, `survivors=[]` - the harness reaped nothing because nothing
survived. Phase PASS: `outcome.clientExited/vibeExited/terminalExited=true`,
`childrenSurvived=[]`. `acpTerminalObserved=false` reconfirms F2 on win32: vibe
local mode sends no ACP `terminal/*`, the long-running command is its own child
process, so the client never had a terminal to release. The first win32 attempt
failed step 1 because the runner waited for a `terminal/create` that vibe never
sends (F2); commit bc9e7ab detects the `execute` tool call instead, writes the
pids before the prompt, treats `terminalPid`/`children` as informational and
reaps the runner unconditionally. That failed run is not the committed
evidence. Because the client was killed without `/T` and without running its
guards, this phase exercises vibe-side stdin-EOF exit and OS cleanup, not our
win32 `taskkill /T /F` tree-kill path (section 12.6).

### 12.2 Findings

- F1 (vibe behaviour, not a client defect): `session/list` indexes persisted
  session logs, which vibe writes on the first turn
  (`core/session/session_loader.py`), so a freshly created, unprompted session
  is absent from the list although `session/load` of that same id succeeds.
  Phase 1 therefore asserts the round-trip and the mapping and records the
  absence. `usage_update` did fire during `session/new` and `session/load`
  replay; `available_commands_update` arrived after `session/new`;
  `config_option_update` was not observed non-billably (it needs a live config
  change, and the `session/new` response already carries modes and config
  options).
- F2 (vibe behaviour, protocol consequence): in local mode vibe 3.1.2 executes
  tools itself, so client-advertised `fs/read_text_file`, `fs/write_text_file`
  and `terminal/*` were never invoked by the real harness
  (`terminalCreates=0`, `fsWrites=[]`). Our handlers stay protocol-correct and
  fake-agent-verified; for real vibe, path containment of a tool write rests on
  vibe's own permission prompt firing first, which it did (one permission
  request, answered `allow_once`). Phase 4 reconfirmed F2 on win32:
  `acpTerminalObserved=false`, the long-running command was vibe's own child.
  Consequence: the client's path jail does not constrain vibe's builtin tool
  execution; the operative control is vibe's permission prompt (`SECURITY.md`,
  section "Security boundary: agent-side tool execution (Vibe local mode)").
- F3 (client defect, fixed): post-cancel trailing `session/update`
  notifications reopened a streaming tail, so the view model never returned to
  idle (phase 3 step 5). Fixed in d18b70b with the turn-closed gate; covered by
  unit and session regression tests. Live confirmation of the fix is pending a
  further billable run.

### 12.3 Strict classification

- Verified against real Vibe: asserted and observed in a live run or supplied by
  the user's own live run on WSL/Windows; evidence file or section cited.
- Fake-agent only: implemented and covered by fake-agent unit/integration tests
  (and, where noted, vibe source comparison), but not observed from the real
  harness.
- Failed-then-fixed: a live run failed, the cause was fixed and regression
  tested; the fix has not been re-verified live.
- Not applicable: cannot be exercised on this host or feature deliberately not
  implemented.
- Pending: the harness step exists and is committed, but it needs a host or a
  paid run not available here. No phase is pending as of 2026-11-24.

### 12.4 Updated feature matrix

Extends the section 6 matrix with the live results.

| Feature | Classification | Basis |
|---|---|---|
| initialize (v1) | Verified against real Vibe | phase 1 + `--check`; real capabilities recorded |
| session/new | Verified against real Vibe | phase 1; user WSL/Windows run |
| session/prompt + streaming text | Verified against real Vibe | phase 2 end_turn, phase 3 cancelled; user WSL/Windows run |
| tool_call / tool_call_update diff rendering | Verified against real Vibe | phase 2 diff `hello world` -> `goodbye world` |
| usage_update | Verified against real Vibe | `session/new`, load replay, post-turn |
| available_commands_update | Verified against real Vibe | after `session/new`, 14 commands routed |
| config_option_update | Fake-agent only | not observed non-billably; modes/config options arrive in the `session/new` response |
| session/list | Verified against real Vibe | phase 1 (8 entries mapped); F1 for unprompted sessions |
| session/load (replay routing) | Verified against real Vibe | phase 1, 2 updates routed before the response |
| session/close + idempotent re-close | Verified against real Vibe, Fixed | phase 1: raw `-32602` tolerated (D1, d504ff9) |
| session/cancel (unknown id) | Verified against real Vibe | phase 1: notification, agent logged `SessionNotFound`, connection alive |
| session/cancel (mid-tool) | Verified against real Vibe | phase 3: `stopReason=cancelled`, cancel reached the agent |
| session/request_permission | Verified against real Vibe | phase 2: vibe option ids, answered `allow_once` |
| fs/read_text_file, fs/write_text_file | Fake-agent only | F2: `fsWrites=[]` with real vibe local mode |
| terminal/create, output, wait, kill, release | Fake-agent only | F2: `terminalCreates=0`; fake-agent e2e plus orphan sweep |
| elicitation/create (defensive `-32602`) | Fake-agent only | not advertised, so vibe disables user-input tools |
| auth error `-32000` mapping | Fake-agent only | not triggered live (harness authenticated) |
| `-31001..-31008` harness errors | Fake-agent only | not triggered live |
| unknown update tag / unknown notification (`_`-methods) | Fake-agent only | no `_`-method arrived during phases 1-3 |
| store turn-closed gate after cancel | Failed-then-fixed | phase 3 step 5, d18b70b, unit + session regressions |
| process cleanup / orphan prevention on win32 | Verified against real Vibe | phase 4 win32 2026-11-24: client killed `taskkill /F` without `/T`; vibe exited on stdin EOF, 2/2 children dead, `survivors=[]` |
| win32 `taskkill /T /F` tree kill in `src/process` | Unit-simulated | phase 4 did not exercise our guard path: the client was killed without `/T` and ran no exit hooks (section 5) |
| session/resume, session/fork, session/delete, setSessionMode, setConfigOption | Not implemented (deliberate) | docs/acp-compatibility.md:36-41 |

### 12.5 Gates after the fixes (2026-11-24, this tree)

| Gate | Command | Exit | Result |
|---|---|---|---|
| build | `npm run build` | 0 | clean emit |
| typecheck | `npm run typecheck` | 0 | strict, zero errors |
| lint | `npm run lint` | 0 | eslint, zero problems |
| unit | `npm run unit` | 0 | 16 files, 247 tests passed |
| integration | `npm run integration` | 0 | 5 files, 38 tests passed |
| mandate audit | `npm run audit:mandate` | 0 | clean, 97 files, 732,105 bytes |

Re-run 2026-11-24 after the phase-4 documentation update (docs-only change):
build, typecheck, lint, unit 247/247, integration 38/38 and audit:mandate all
exit 0; the byte count above is from that run.

### 12.6 Remaining limitations

1. Phase 4 is done (2026-11-24, win32): the client was killed abruptly without
   `/T` and vibe exited on stdin EOF with zero surviving children. The win32
   kill paths in `src/process` - `taskkill /T /F` tree kill, `killAllSync`,
   `releaseAll` - are still unit-simulated, because phase 4 killed the client
   before any of its guards could run; it verifies vibe-side stdin-EOF exit and
   OS cleanup, not our tree-kill path.
2. The ACP fs/terminal reverse path has not been observed with real vibe in
   local mode (F2). Client-side path-jail safety for real vibe therefore relies
   on vibe's own permission prompt, which did fire, not on our handlers being
   exercised.
3. `config_option_update` and the `_`-prefixed extension notifications have not
   been seen from the real harness; they remain fake-agent and source-reading
   only.
4. `live-phase2.json` and `live-phase3.json` are pre-rescore/pre-fix artefacts.
   The D1 fix is confirmed live by phase 1; the F3 fix is confirmed by unit and
   integration regressions but not by a fresh billable run (quota).
5. Phase 3 could not track a terminal pid (vibe executed locally), so "the
   long-running child died" is inferred from the post-shutdown process sweep,
   not from a pid it captured.
6. This is not a universal compatibility claim: it covers ACP v1 against
   `vibe-acp` 3.1.2 on Debian WSL and native Windows (phase 4, 2026-11-24), with
   the prompt path seen on both by the user.
