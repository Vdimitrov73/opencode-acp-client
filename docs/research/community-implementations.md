# Research: Community ACP client/agent implementations (T03)

Task T03, plan 20261123-opencode-acp-client. Read-only research, exploration_mode: scan.
Research date: 2026-11-23. Companion reports: docs/research/vibe-harness.md (T01),
docs/research/acp-protocol.md (T02).

Goal: extract reusable PATTERNS (lifecycle, timeouts, cleanup, permissions, streaming)
from existing ACP implementations for our standalone TypeScript ACP v1 TUI client whose
agent is the `vibe-acp` subprocess. No code copying anywhere; licenses noted per source.

## 1. Sources at a glance

| Source | Role | License | Link |
|---|---|---|---|
| alvinunreal/oh-my-opencode-slim | OpenCode plugin that runs external ACP agents as subagents (ACP client inside a tool) | MIT | https://github.com/alvinunreal/oh-my-opencode-slim |
| josephschmitt/opencode-acp | OpenCode AS an ACP agent (reverse direction) | NONE (no LICENSE file; GitHub API license=null) | https://github.com/josephschmitt/opencode-acp |
| opencode.ai/docs/cli/acp | Official docs: `opencode acp` = agent side only | n/a (docs) | https://opencode.ai/docs/cli/acp/ |
| anomalyco/opencode#51646 | Feature request "OpenCode as ACP client" - closed as not planned | n/a | https://github.com/anomalyco/opencode/issues/51646 |
| pi-is314/opencode-acp-client | Community "opencode-acp-client" TUI (verified, see sec. 4) | Apache-2.0 | https://github.com/pi-is314/opencode-acp-client |
| Zed agent_servers | Editor ACP client reference (Rust) | n/a | https://github.com/zed-industries/zed/blob/main/crates/agent_servers/src/acp.rs |
| yetone/avante.nvim | Neovim ACP client | n/a | https://github.com/yetone/avante.nvim (lua/avante/libs/acp_client.lua) |
| agentclientprotocol.com/get-started/clients | Official ACP client list | n/a | https://agentclientprotocol.com/get-started/clients |

## 2. oh-my-opencode-slim: external ACP agent execution (MIT)

Repo: https://github.com/alvinunreal/oh-my-opencode-slim (default branch `master`,
~10.3k stars, license MIT per GitHub API `license.spdx_id=MIT`; LICENSE file present).
Key files: `docs/acp-agents.md`, `src/tools/acp-run.ts` (read in full, master @
39e783d tree; DeepWiki corroborates at commit bd3a4a5c).

Design: each `acpAgents.<name>` config entry becomes a wrapper subagent whose only tool
is `acp_run(agent, prompt, model?, cwd?, timeout_ms?)`. Each invocation spawns a FRESH
subprocess and session (no reuse, parallel calls safe). The host asks launch permission
before spawn.

### 2.1 Reusable patterns extracted (patterns, not code)

- Spawn: `spawn(command, args, { cwd, env: {...process.env, ...config.env}, stdio: 'pipe', windowsHide: true })`.
  - `command` is only the executable; flags go in `args`.
  - Env: inherit parent env, overlay only the explicitly configured extras; never inject secrets.
  - `windowsHide: true` prevents console windows for GUI-subsystem agents on Windows.
- Transport: NDJSON over pipes; line-split stdout with `readline.createInterface`; stderr
  drained into a ring buffer for error messages; stdin write errors reject pending requests;
  child `error`/`exit` events reject ALL pending requests with code/signal info.
- Request/response correlation: incrementing id -> pending Map; responses matched by id;
  RPC errors surfaced as Error with `.code`/`.data` attached.
- Non-JSON line on stdout = protocol violation: reject pending, close the client. Never
  treat stdout as human-readable.
- Shutdown ladder (orphan prevention), all awaited in `finally`:
  1. if a turn is active: send `session/cancel` notification with a short flush window (250 ms);
  2. `child.stdin.end()` (graceful EOF - cross-platform shutdown signal);
  3. wait for exit up to 1000 ms;
  4. `kill('SIGTERM')`, wait up to 1000 ms;
  5. `kill('SIGKILL')`, wait up to 500 ms.
  `close()` is idempotent (memoized promise) and `settled` flag drops late notifications.
- Timeouts: one `timeoutMs` budget (0 = disabled, max 2147483647 ms per docs/configuration.md)
  covering startup + model selection + prompt; a `TimerSeam` abstraction makes it testable;
  abort/timeout triggers `client.close()`; `finally` clears the timer and always awaits cleanup.
- Capability/model selection: require EXACTLY ONE select-type config option with id or
  category `model`; validate the requested value against flat or grouped `options`; call
  `session/set_config_option`; CONFIRM the response returns the same id + currentValue;
  any mismatch aborts the run BEFORE sending a prompt. No silent fallback, no legacy
  `session/set_model` emulation.
- Auth: on `session/new` failure with auth-required (code -32001 OR message containing
  "auth_required"/"auth required" - note: spec/vibe use -32000, so sniff both code and
  message), if `initialize` advertised `authMethods`, call `authenticate` with the FIRST
  method id, then retry `session/new` once.
- Permissions: `session/request_permission` is the only reverse method implemented;
  `permissionMode` ask|allow|reject maps to the first option whose `kind` starts with
  `allow*` or `reject*` (dynamic option list, not fixed ids). Fail-closed: any error or
  abort -> reply with the reject option, else `{outcome:{outcome:'cancelled'}}`. In `ask`
  mode the host UI is consulted, with an abort listener so a closed client stops waiting.
  ALL other agent->client requests get an explicit `-32601` error (never silence - an
  unanswered reverse request deadlocks the agent).
- Streaming: collect `agent_message_chunk` text deltas; render progress by folding
  `tool_call`/`tool_call_update` (keyed by toolCallId, status glyphs, title preserved from
  earlier update when a status-only update omits it) and `plan` (whole-block replace) into a
  rolling capped log (cap 40 entries, tail 20) reported to the host TUI as tool metadata.
  Turn completion is detected by the `session/prompt` response plus a drain heuristic
  (pending reverse requests == 0 and quiet for 100 ms) - a heuristic; the SDK's
  `stopReason` on the prompt response is the more robust signal (our T02 plan).
- Caller binding: `acp_run` rejects calls from any agent other than its own wrapper;
  unknown agent name -> error listing configured names.

### 2.2 License note

MIT - ideas and patterns freely reusable; per task instructions we do NOT copy code.

## 3. josephschmitt/opencode-acp: OpenCode as ACP agent (reverse direction)

Repo: https://github.com/josephschmitt/opencode-acp (26 stars, created 2025-09-04).
NO LICENSE FILE exists (raw LICENSE 404; GitHub API `license: null`; package.json `files`
lists a LICENSE that is absent) => effectively all-rights-reserved; treat as reference-only,
do not copy. Stack: TypeScript, deps `@zed-industries/agent-client-protocol@0.2.0-alpha.6`
(ancient alpha SDK - predates the official `@agentclientprotocol/sdk`), express,
`@modelcontextprotocol/sdk`, diff, uuid.

Architecture (README + src/opencode-agent.ts + src/opencode-client.ts + src/mcp-server.ts,
all read):

- Per ACP session: spawn `opencode serve --hostname 127.0.0.1 --port 0` with
  cwd = session cwd and `OPENCODE_CONFIG_CONTENT` injected to disable builtin tools
  (read/write/edit/multiedit/bash/patch) and register a per-session MCP HTTP bridge.
- Server URL discovery: regex stdout/stderr for "opencode server listening on (http...)";
  5 s deadline, then `child.kill()` + throw with captured output. Brittle but works.
- Process cleanup: `stop()` = `child.kill()` + `await once(child, 'exit')`.
- Streaming: SSE subscribe to `/event` with manual `\n\n` framing and `data: ` parsing;
  text/reasoning parts streamed as DELTAS via per-part seen-length tracking
  (`text.slice(prevSeen)`); tool parts mapped to tool_call/tool_call_update with
  status pending->completed/failed.
- Prompt: POST parts, then POLL `GET /session/:id/message/:id` every 150 ms until
  `time.completed`; hard safety cap of 10 min returning `stopReason: "refusal"` (a wrong
  stop reason - a compat smell, do not copy); `session/cancel` maps to
  `POST /session/:id/abort`.
- Permission routing (the interesting part for us): a per-session MCP HTTP server
  (express + StreamableHTTP on 127.0.0.1:0) exposes `read`, `write`, `multi-edit`, `Bash`
  tools that call BACK INTO the ACP client: `fs/read_text_file`, `fs/write_text_file`,
  `terminal/create`+`wait_for_exit`+`output`+`release`. Tools are only registered if the
  client advertised the matching `clientCapabilities` (fs.readTextFile / fs.writeTextFile /
  terminal). `multi-edit` computes a diff and sends the full new content through
  `fs/write_text_file` so the client shows a reviewable write; Bash uses
  `outputByteLimit: 32000` and a `Promise.race` timeout around `waitForExit`, then `release()`.

Lessons for a CLIENT: expect agents to route file/shell actions back through
`fs/*` and `terminal/*` when advertised; implement them with root-set checks (cwd +
additionalDirectories) at time of use; answer `terminal/release` by killing; the MCP-bridge
trick is agent-side only and irrelevant to us.

## 4. Verdict on OpenCode's own directions + the community "opencode-acp-client"

### 4.1 OpenCode-as-ACP-agent vs client (opencode.ai/docs/cli/acp + issue #51646)

- `opencode acp` (https://opencode.ai/docs/cli/acp/) runs OpenCode AS an ACP agent:
  NDJSON JSON-RPC v1 on stdin/stdout, private OpenCode server per process, no network port,
  exits when the client closes stdin, one process serves many sessions. initialize
  advertises `loadSession: true`, `mcpCapabilities {http:true,sse:false}`,
  `promptCapabilities {embeddedContext:true,image:true}`, `sessionCapabilities
  {additionalDirectories,close,delete,fork,list,resume}`. Auth method `opencode-login`
  (agent auth; terminal auth if `clientCapabilities.auth.terminal`; `_meta["terminal-auth"]`
  variant). `session/load` replays history; `session/list` pages 100/cursor; one prompt at
  a time per session; permissions offer exactly 3 options once/always/reject; config
  options `model`/`effort`/`mode` set via `session/set_config_option` (2.x has NO
  `session/set_model`); `session/close` interrupts and detaches but keeps the saved session.
- Issue https://github.com/anomalyco/opencode/issues/51646 ("[FEATURE]: ACP client mode -
  drive external ACP agents (Codex, Claude Code) from OpenCode") was opened 2026-09-27 and
  CLOSED AS NOT PLANNED the same day; the bot listed duplicates #28991, #5182, #24038,
  #18106, #35550. Third-party harnessnotes (https://harnessnotes.com/acp, updated
  2026-10-23) states: "OpenCode is only an ACP agent; neither 2.x nor 1.x contains ACP
  client code to launch or drive other ACP agents."
- HONEST VERDICT: OpenCode supports being an ACP AGENT (`opencode acp`) but has NO native
  ACP CLIENT mode and no supported SDK/extension/public TUI integration for driving
  external agents. There is therefore nothing supported to reuse for our standalone
  client; third-party client-in-plugin approaches exist (oh-my-opencode-slim `acpAgents`,
  sec. 2; aorizondo/opencode-claude-code-acpbridge, an OpenCode v2 plugin wrapping
  `claude-agent-acp` as a provider) but they embed the client inside OpenCode, which our
  plan explicitly rejects. Our independent-app decision stands.
- Compat note: the ACP registry entry for `opencode` downloads the 1.x binary by default
  (harnessnotes); 2.x requires pointing `command` at the 2.x binary. v1 vs v2 speak
  different event vocabularies (see sec. 4.2).

### 4.2 The community "opencode-acp-client" - IDENTIFIED

The project exists and is unambiguous:
https://github.com/pi-is314/opencode-acp-client
- Listed on the official ACP site (https://agentclientprotocol.com/get-started/clients,
  CLI and TUI section): "opencode-acp-client - terminal ACP client that borrows opencode v2's
  TUI as its interface: one command starts the TUI against any ACP agent over stdio, with
  session resume, model switching from the agent's own catalog, permission and form dialogs,
  and an end-to-end suite run against five real agents" - link points to pi-is314's repo.
- GitHub API: created 2026-11-21T03:28:54Z, updated 2026-11-21, pushed 2026-11-23, 1 star,
  0 forks, 1 open issue, default branch `main`, single contributor pi-is314,
  LICENSE = Apache-2.0 (spdx apache-2.0, LICENSE file present, 11363 bytes).
- Description: "opencode v2 tui connect to any acp agent". npm package `opencode-acp-client`
  (public), bins `opencode-acp-client` and `oc-acp-client`, engines node >= 20,
  deps `@agentclientprotocol/sdk ^2.8.0` + `zod ^4.6.7` (devDeps typescript/vitest/ajv).
- Architecture (README + docs/ARCHITECTURE.md + docs/ACP-CLIENT-OBLIGATIONS.md + repo tree):
  a bridge process serves the opencode v2 HTTP/SSE API (`src/server.ts`, ~270 KB) to a
  SEPARATE opencode v2 TUI subprocess it spawns (`src/opencode-bin.ts`, refuses v1) -
  i.e. it USES OpenCode as the UI, talking to its published HTTP API, while
  `src/acp/client.ts` is the actual ACP client (spawn, NDJSON, correlation, per-request
  120 s timeouts, callback answering). One ACP connection per agent program, sessions
  multiplexed (one agent crash kills all its sessions); agent spawned lazily on first
  prompt; HTTP prompt response is a placeholder, real content flows over SSE; tabs
  hydrated lazily because `session/load` on a fresh agent process is expensive and some
  agents refuse concurrent loads; SIGINT/SIGTERM dispose every agent and shell by explicit
  PID (never name-based kill); session map in `~/.opencode-acp-client/` stores only
  ids/directory/title/argv (no message content, no credentials); resume via loadSession ->
  resume -> new-session fallback.
- Its `docs/ACP-CLIENT-OBLIGATIONS.md` is an excellent checklist: advertise ONLY what you
  implement (`clientCapabilities` exactly `{elicitation:{form:{}}}`); gate
  `session/load`/`session/list` on advertised caps; EVERY reverse request gets a result or
  explicit error (`-32601` for unsupported, `-32602` for unadvertised elicitation mode);
  on `session/cancel` answer all pending permissions with `cancelled` and close unfinished
  tool calls; filter prompt content blocks by advertised `promptCapabilities`; refuse
  elicitation form schemas you cannot render completely (`-32602`) rather than half-render.
- DO NOT CONFLATE with: quanzefeng/AideAgent's `opencode-acp-client.ts` (different project,
  it spawns `opencode acp`), or the similarly-named entries in the clients list (acpx, lucid,
  Martty, Hydra, Hash, SpurCode, Orca CLI, Nori CLI, pool, Raven, acp-runner).
- FIT TO OUR PLAN: it is NOT reusable as a base for us - it requires the opencode v2 binary
  as its UI and tracks a per-release compatibility matrix (docs/COMPAT-OPENCODE.md: measured
  2.0.0-2.3.0), which violates our "independent app, NO OpenCode internals" decision. Also
  immature: 2 days old, 1 star. Use it only as a pattern reference (its ACP client
  obligations doc and lifecycle rules), license Apache-2.0 means even copying would be
  legal, but we still only extract patterns.

### 4.3 Other ACP client TUIs / editors (lifecycle + permission UX patterns)

- Zed (https://zed.dev/docs/ai/external-agents; crates/agent_servers/src/acp.rs):
  spawns agent via non-interactive shell with piped stdio and cwd=root; stderr line-logged;
  `Drop` kills the child; PR #45902 (merged 2025-12-31) "Fix process leaks after terminating
  ACP server"; after child exit it drains stdout/stderr for only 250 ms because descendants
  can keep the pipes open (`EXIT_DRAIN_TIMEOUT`) - lesson: do not wait indefinitely for pipe
  EOF after exit; tries ACP v2 negotiation first, falls back to v1. Custom agents configured
  as `agent_servers: {name: {type: "custom", command, args, env}}`.
- avante.nvim (lua/avante/libs/acp_client.lua; Japanese deep-dive 2026-06-05; PR #3169):
  `vim.uv.spawn` with piped stdin/stdout/stderr; NDJSON line buffering; initialize ->
  session/new or session/load (gated on `loadSession`); on session-not-found during prompt
  it drops the stale client+session and falls back to prompt-level history reconstruction;
  cancel waits up to 2 s then terminates an unresponsive connection; PR #3169 "terminate
  launcher process trees" - kill the whole process GROUP, not just the launcher, to avoid
  orphans; passes HOME/PATH explicitly because GUI-launched Neovim has a different PATH.
- Official clients list (agentclientprotocol.com/get-started/clients), CLI/TUI section:
  acpx (openclaw/acpx), Hash (tfcace/hash), Hydra (smagnuso/hydra-acp), lucid
  (Kagura-0001/lucid, MIT, zero-dep Node TUI for agy/gemini/opencode/goose/claude/codex),
  Martty (openma-ai/Martty, Rust/ratatui), Nori CLI, Orca CLI (stablyai/orca),
  pool (poolsideai), Raven, SpurCode (getspur/SpurCode, Rust multi-agent worktree TUI),
  acp-runner (ranvirsingh/acp-runner), Intelligent Terminal (microsoft). Editors: Zed,
  JetBrains, VS Code extensions, neovim via CodeCompanion/agentic.nvim/avante.nvim/hermes.nvim,
  Emacs agent-shell.el, Qt Creator, Sublime, Pulsar, Obsidian plugins.

## 5. Compatibility problems / cross-source gotchas

1. Auth error code drift: spec and vibe-acp use -32000 (`auth_required`); oh-my-opencode-slim
   checks -32001 OR message sniffing ("auth_required"/"auth required"). Sniff both code and
   message; do not rely on one code.
2. Permission option sets differ per agent: OpenCode offers exactly 3 options
   (once/always/reject); vibe-acp offers 4-6 dynamic options incl. path-scoped
   allow_always variants; vibe treats a `cancelled` outcome as DENY. Render options
   dynamically; never hardcode option ids.
3. Turn completion signals differ: oh-my-opencode-slim uses a drain heuristic; the robust
   signal is the `session/prompt` response `stopReason`. josephschmitt's adapter uses a
   10-min poll cap and mislabels timeout as `refusal` - do not copy that.
4. `session/list` cursor is ignored by vibe-acp (no server-side pagination) but honored by
   OpenCode (100/page) - follow `nextCursor` opaquely, tolerate its absence.
5. vibe-acp ignores the client's requested protocolVersion and always answers 1; OpenCode
   answers v1 too. Send 1; if an agent answers 2 (v2 preview), close per spec.
6. Closed SessionUpdate union in the TS SDK v1 stable: unknown update variants are dropped
   (logged) by the SDK router, not delivered to wildcard handlers; unknown notification
   METHODS do reach the "*" fallback. Plan rendering accordingly (T02 sec. 8).
7. josephschmitt/opencode-acp pins `@zed-industries/agent-client-protocol@0.2.0-alpha.6`
   (pre-official SDK) and has NO license - reference only, never a dependency.
8. oh-my-opencode-slim hand-rolls JSON-RPC over readline instead of using the SDK; fine for
   a tool, but for our TUI the official `@agentclientprotocol/sdk@^2.9.1` (client() API) is
   the supported path (T02 sec. 5).
9. ACP registry `opencode` entry ships the 1.x binary; v2 must be selected manually, and
   v1/v2 TUI event vocabularies differ (pi-is314 refuses v1). If we ever interoperate with
   opencode-acp-client, pin `opencodeVersion >= 2.0.0`.
10. Process-tree orphans: agents that spawn their own children (launchers, shells) can
    outlive the direct child; Zed caps post-exit drain at 250 ms, avante kills process
    trees, oh-my-opencode-slim escalates stdin EOF -> SIGTERM -> SIGKILL. Adopt the
    escalation ladder + bounded drain; kill by PID/process group, never by name.
11. stdout purity: all three researched implementations treat stdout as NDJSON-only and
    stderr as logs; non-JSON stdout is a fatal protocol error (oh-my-opencode-slim closes).
    vibe-acp additionally can write multi-MB lines (base64 images; SDK buffer 50 MB).
12. Env inheritance: pass HOME/PATH through (GUI-launched processes have different PATH -
    avante lesson); only forward explicitly configured vars to the child (vibe precedence:
    process env beats ~/.vibe/.env).

## 6. Gaps / not verified

- oh-my-opencode-slim exact `MAX_ACP_TIMEOUT_MS` constant value in src/config (docs state
  max 2147483647 ms); not needed for our client.
- pi-is314/opencode-acp-client deep source review limited to README, ARCHITECTURE.md,
  ACP-CLIENT-OBLIGATIONS.md, package.json, repo tree (scan mode); src/acp/client.ts (47 KB)
  not read line-by-line.
- Zed PR #45902 and avante PR #3169 details taken from PR titles/diffs in search results,
  not full diff review.
- No live probing of any of these projects (read-only, scan mode); all claims from source
 /docs as cited.
