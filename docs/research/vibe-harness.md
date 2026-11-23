# Research: Mistral Vibe harness (`vibe-acp`) as an ACP v1 server

Task T01, plan 20261123-opencode-acp-client. Read-only research for building
`opencode-acp-client`, a pure ACP v1 client that spawns `vibe-acp` over stdio.
The client must never implement an agent loop, never call Mistral APIs
directly, and never read/copy/log credentials.

Research date: 2026-11-23. Repo snapshot: github.com/mistralai/mistral-vibe
at tag/branch HEAD, `pyproject.toml` version `3.1.4` (released 2026-11-20 per
CHANGELOG.md line 8). Cloned to /tmp/opencode/mistral-vibe for citation.

## 1. Sources

- Docs: https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides
- Docs: https://docs.mistral.ai/vibe/code/cli/install-setup
- Docs: https://docs.mistral.ai/vibe/code/cli/configuration
  (note: the URL given in the task, .../vibe/code/configuration, returns 404;
  the live page is under /vibe/code/cli/configuration)
- Repo: https://github.com/mistralai/mistral-vibe
  - docs/acp-setup.md
  - pyproject.toml (version, dependencies, [project.scripts])
  - vibe/acp/entrypoint.py, vibe/acp/agent.py, vibe/acp/auth.py,
    vibe/acp/session_updates.py, vibe/acp/tool_io.py, vibe/acp/utils.py,
    vibe/acp/models.py, vibe/acp/exceptions.py, vibe/acp/acp_logger.py
  - vibe/core/paths/_vibe_home.py, vibe/core/paths/_local_config_files.py,
    vibe/core/config/harness_files/_harness_manager.py,
    vibe/core/config/vibe_schema.py
  - CHANGELOG.md
- ACP Python SDK pinned by the repo: `agent-client-protocol==0.11.0`
  (pyproject.toml dependencies; uv.lock line 28-36). Wheel fetched from
  PyPI and inspected: `acp/meta.py` line 49 `PROTOCOL_VERSION = 1`,
  generated from schema-v1.16.0. SDK upstream repo:
  github.com/agentclientprotocol/python-sdk.

## 2. How vibe-acp is installed and launched

- The Vibe CLI is a Python package `mistral-vibe` installed via
  `curl -LsSf https://mistral.ai/vibe/install.sh | bash`, which installs/upgrades
  it with `uv tool install`/`uv tool upgrade` and puts `vibe` and `vibe-acp`
  on PATH (docs .../cli/install-setup, "Install the CLI"). Frozen one-dir
  binaries also exist (vibe-acp.spec, PyInstaller onedir build).
- Console-script entrypoints (pyproject.toml lines 174-177):
  - `vibe = "vibe.cli.launcher:main"`
  - `vibe-acp = "vibe.acp.entrypoint:main"`
  - `vibe-app-server = "vibe.app_server.stdio:main"`
- CLI args accepted by `vibe-acp` (vibe/acp/entrypoint.py:42-49
  `parse_arguments`): only `-v/--version` (prints `vibe-acp <version>`) and
  `--setup` (runs the onboarding wizard by exec'ing the bundled Rust CLI
  with `--setup`, entrypoint.py:52-59, 101-104). No other flags. No required
  args, no required env vars to start the protocol.
- Client config examples (docs/acp-setup.md lines 10-25, 39-49, 79-85):
  spawn `vibe-acp` with no args and empty env (Zed `agent_servers` custom
  entry; JetBrains acp.json; Xcode "Executable" = absolute path of
  `command -v vibe-acp`, interpreter/args/env left empty). Neovim example
  passes `MISTRAL_API_KEY` through from the client env.
- On startup `main()` (entrypoint.py:81-143): reconfigures stdio to line
  buffering (lines 107-109), bootstraps `~/.vibe` with owner-only perms
  (115), initializes the harness files manager for "user" and "project"
  sources (116), starts file logging to `~/.vibe/logs/vibe.log` (117), loads
  `~/.vibe/.env` into the process env via `load_dotenv_values()` (123),
  builds the default orchestrator/config (126), then requires the
  "Unified Harness" runtime and runs the ACP server (139-140). If the
  harness runtime is missing it prints `Error: ...` to stderr and exits 1
  (141-143) before serving any protocol.
- There is no `vibe acp` subcommand in the Rust CLI (vibe/cli-rust/src/main.rs
  has no acp subcommand; `vibe-acp` is a separate binary). `vibe --setup` /
  `vibe-acp --setup` rerun the onboarding wizard (docs install-setup, "Choose
  your access path").

## 3. TTY requirement / piped stdout behavior

- No TTY check exists in the ACP path: grep for `isatty` across vibe/ Python
  sources returns no hits in `vibe/acp/` or the startup path;
  `waking_loop_on_signals` (vibe/core/utils/signals.py:12-27) only sets a
  wakeup fd for signal handling and is a no-op on win32.
- The SDK transport is plain stdio pipes: `run_agent()` with no streams calls
  `stdio_streams()` (acp/core.py lines 37-77 in the 0.11.0 wheel), which
  feeds `sys.stdin.buffer.readline()` from a daemon thread and writes
  responses to `sys.stdout.buffer` with flush (acp/stdio.py `_StdoutTransport.write`,
  `_start_stdin_feeder`). Framing is newline-delimited JSON-RPC:
  `connection.py:180` does `readuntil(b"\n")`.
- Therefore `vibe-acp` speaks ACP on stdout even when stdout is a pipe
  (non-TTY). This is exactly how Zed/JetBrains/Xcode spawn it.
- stdout is reserved for protocol: all logs go to files
  (`~/.vibe/logs/vibe.log`, entrypoint.py:117; ACP message transcript only if
  `VIBE_ACP_LOGGING_ENABLED=1`, written to `~/.vibe/logs/acp/messages.jsonl`
  owner-only, vibe/acp/acp_logger.py:16-21, 44-60). Diagnostics/errors go to
  stderr (e.g. entrypoint.py:142). Our client must treat stdout as
  JSON-RPC-only and never expect human-readable text there.
- Buffer limit: SDK default stdio buffer 50 MB per message
  (acp/core.py `DEFAULT_STDIO_BUFFER_LIMIT_BYTES`); our client must be able
  to read large Content-Length-free NDJSON lines (images embedded base64 can
  be multi-MB).

## 4. Authentication flow (document only; client must NOT read credentials)

- Credentials are shared with the Vibe CLI because everything lives under
  one Vibe home: `VIBE_HOME` (default `~/.vibe`, vibe/core/paths/_vibe_home.py
  via `get_vibe_home`; docs configuration page "Vibe home directory").
  API keys are stored in the OS keyring, or in `~/.vibe/.env`
  (`GLOBAL_ENV_FILE = VIBE_HOME/.env`, _vibe_home.py line 18) when no keyring
  is available; `MISTRAL_API_KEY` in the process env also works and wins over
  `.env` (docs install-setup; vibe/core/config/vibe_schema.py
  `load_dotenv_values` lines 192-213: explicit non-empty process env value
  wins over the .env file).
- `vibe-acp` itself loads `~/.vibe/.env` at startup (entrypoint.py:122-123)
  before serving, and records which keys came from the .env file.
- ACP-level flow (vibe/acp/agent.py `initialize` 478-539):
  - `initialize` does NOT require auth. It returns `authMethods`:
    `browser-auth` ("Sign in through Mistral AI Studio") always when the
    provider supports browser sign-in; `browser-auth-delegated` only if the
    client sends `clientCapabilities._meta["browser-auth-delegated"] = true`;
    and a `terminal` auth method (id `vibe-setup`, runs
    `vibe-acp --setup` / `python --setup`) only if the client sends
    `_meta["terminal-auth"] = true` (agent.py:488-514, auth.py:168-175).
    The terminal method is executed by the CLIENT in a terminal, not by
    vibe-acp on its own stdio.
  - `authenticate(methodId, ...)` (agent.py:542-545 -> auth.py:177-184):
    `browser-auth` runs the browser sign-in (opens URL, polls, persists the
    resulting API key via `persist_api_key` to keyring or `~/.vibe/.env`,
    auth.py:224-252, 321-374); `browser-auth-delegated` is a two-step
    start/complete flow returning `signInUrl`/`attemptId` in `_meta`.
  - If the same tenant is already authenticated, `authenticate` returns an
    empty success without re-signing-in (auth.py:237-241).
  - JetBrains clients (`clientInfo.name` starts with `JetBrains.`) that are
    already authenticated get an empty `authMethods` list (agent.py:515-519,
    utils.py:124-125).
- When auth is incomplete at `session/new`: `_create_session` maps the
  app-server UNAUTHORIZED error to `UnauthenticatedError` = JSON-RPC code
  `-32000`, message `Missing API key for <provider> provider.`
  (agent.py:631-636; vibe/acp/exceptions.py:42-66). So the client should
  expect either an `authMethods` prompt at initialize or a `-32000` error on
  session/prompt/new. vibe-acp does NOT interactively prompt on its own
  terminal during init; the interactive setup is delegated to the client via
  the `terminal` auth method or `vibe-acp --setup`.
- Extension methods: `_/auth/status` returns `{authenticated, authState,
  signOutAvailable, customDomain, ...}`; `_/auth/signOut` removes the key
  (agent.py ext_method cases at 1184-1195; auth.py:186-222).
- Admin-pinned console: `VIBE_CUSTOM_CONSOLE_URL` env var pins the console
  for browser sign-in (docs install-setup; auth.py:376-387).

## 5. Config loading order (global vs project, cwd)

- Vibe home: `VIBE_HOME` env var overrides `~/.vibe`; it holds config.toml,
  .env, agents/, prompts/, skills/, plugins/, logs/ (docs configuration
  "Vibe home directory"; _vibe_home.py).
- Merge order (docs configuration "Configuration file locations" and
  "Configuration precedence"): project `.vibe/config.toml` (closest one found
  by walking up from the working directory, not past the home dir) overrides
  user `~/.vibe/config.toml`; overall precedence high-to-low: admin config >
  active agent's settings > CLI flags/session > `VIBE_<KEY>` env vars >
  project .vibe/config.toml > user ~/.vibe/config.toml.
- Project layer is keyed off the SESSION cwd, not the vibe-acp process cwd:
  `session/new` takes `cwd` and passes it as `SessionOptions.cwd`
  (agent.py:548-562, 618-629). The harness files manager treats the trusted
  cwd as the project root: `project_source_enabled` requires "project" in
  sources, and `_trusted_workdir` requires the cwd to be in the trust store
  (`~/.vibe/trusted_folders.toml`); only then is `<cwd>/.vibe/config.toml`
  loaded (harness_files/_harness_manager.py:103-131). `find_local_config_dirs`
  inspects only the root itself for `.vibe/` and `.agents/` (skills, plugins,
  agents subdirs) (paths/_local_config_files.py:63-80). `additionalDirectories`
  in session/new are added as extra trusted workspace roots (docs
  configuration "Working directory" describes `--add-dir` semantics;
  agent.py:548-562).
- Env vars: any config key has a `VIBE_<KEY>` override (e.g.
  `VIBE_ACTIVE_MODEL`, `VIBE_STRICT_CONFIG=1`, `VIBE_HOME`,
  `VIBE_CUSTOM_CONSOLE_URL`, `VIBE_BASE_URL`, `VIBE_MAX_SHELL_TIMEOUT_SECONDS`,
  `VIBE_ACP_LOGGING_ENABLED`); grep of vibe/core/config sources.
- MCP servers: `mcp_servers` table in config.toml (docs configuration "MCP
  servers"), plus per-session `mcpServers` param in session/new and
  session/load, projected to the harness (agent.py:306-330
  `_project_acp_mcp_servers`; `_create_session` 618-629). Connector
  (first-party MCP) state is exposed via ext methods `connectors/list`,
  `connectors/authUrl`, `connectors/connect`, ... (agent.py:1644-1676).
- Skills: `skill_paths`, `enabled_skills`, `disabled_skills` in config.toml;
  discovered from `.vibe/skills/` and `.agents/skills/` (docs configuration
  "Skills"; CHANGELOG 2.2.0). Agents/profiles: `~/.vibe/agents/` +
  `default_agent` (docs "Default agent").
- `strict_config = true` / `VIBE_STRICT_CONFIG=1` makes unknown keys fatal
  instead of warnings (docs configuration "Check your configuration").

## 6. ACP protocol version and advertised capabilities

- SDK: `agent-client-protocol==0.11.0` (pyproject.toml dependencies; uv.lock
  28-36). In that wheel, `acp/meta.py:49` says `PROTOCOL_VERSION = 1`
  (schema-v1.16.0). There is no experimental v2 in 0.11.0.
- The agent runs with `run_agent(..., use_unstable_protocol=True)`
  (vibe/acp/agent.py:1839-1845), which enables unstable methods/capabilities
  (session/resume, session/fork, usage in PromptResponse, elicitation,
  plan capabilities, etc.) without changing the wire version.
- `initialize` handler (agent.py:478-539) IGNORES the client's
  `protocolVersion` (`del protocol_version`, line 485) and always responds
  `protocolVersion = 1` (line 532, PROTOCOL_VERSION from `acp`). So we must
  send `protocolVersion: 1` and expect `1` back.
- `initialize` response advertises (agent.py:520-538):
  - `agentCapabilities.loadSession = true`
  - `promptCapabilities = { audio: false, embeddedContext: true, image: true }`
  - `sessionCapabilities = { close: {}, list: {}, fork: {} }`
  - `agentInfo = { name: "@mistralai/mistral-vibe", title: "Mistral Vibe",
    version: <vibe version> }`
  - `authMethods` (see section 4)
- Client capabilities the agent reads (agent.py:441, 672-710; SDK schema
  ClientCapabilities line 5040+):
  - `fs.readTextFile` / `fs.writeTextFile` -> enables filesystem/read|write
    client tools (agent.py:690-694)
  - `terminal: true` -> enables terminal client tool (agent.py:695-696)
  - `elicitation.form` -> enables user-input questions instead of disabling
    interactive tools (`_supports_user_input`, agent.py:680-684;
    NON_INTERACTIVE_DISABLED_TOOLS otherwise, 613-617)
  - `_meta["browser-auth-delegated"]=true` and `_meta["terminal-auth"]=true`
    opt-ins for extra auth methods (agent.py:488, 492)
- Client should send `clientInfo` (name/version); name prefix `JetBrains.`
  changes auth-method behavior (agent.py:515-519).

## 7. Full list of CLIENT-side requests vibe-acp can make

From SDK 0.11.0 `acp/meta.py` CLIENT_METHODS plus vibe code paths:

| JSON-RPC method (agent -> client) | Where vibe-acp calls it | Gated by client capability |
|---|---|---|
| `session/update` (notification) | agent.py:592 (history replay on load), 765 (live events), 1815 (`config_option_update`); tool_io.py:76 (terminal ref) | always |
| `session/request_permission` (request) | agent.py:915 (`self.client.request_permission`) | approvals (always offered; see section 9) |
| `elicitation/create` (request) | agent.py:976 (`self.client.create_elicitation`, form mode) | `elicitation.form` |
| `fs/read_text_file` | tool_io.py:39-45 | `fs.readTextFile` |
| `fs/write_text_file` | tool_io.py:50-55 | `fs.writeTextFile` |
| `terminal/create` | tool_io.py:60-74 | `terminal: true` |
| `terminal/output` | tool_io.py:101-106 | `terminal: true` |
| `terminal/wait_for_exit` | tool_io.py:91-96 | `terminal: true` |
| `terminal/kill` | tool_io.py:109-111 | `terminal: true` |
| `terminal/release` | tool_io.py:115-117 | `terminal: true` |
| `_/<ext>` notifications: `session/retrying` (agent.py:775, method const line 405), `config/changed` (agent.py:413, line 408), `voice/transcriptionDelta| narrationPrep| narrationDone| narrationError` (voice.py:42-44, sent only for voice ext calls) | ext_notification prepends `_/` (agent.py:401-413, 1414) | always (client may ignore) |
| `mcp/connect`, `mcp/message`, `mcp/disconnect`, `elicitation/complete` | in SDK CLIENT_METHODS; grep of vibe/acp for connect_mcp/mcp calls: no matches in the ACP path (connectors are driven via ext methods `connectors/*` instead, agent.py:1644-1676) | n/a |

Agent-side ext REQUESTS the client can call (agent.py ext_method, 1183+):
`auth/status`, `auth/signOut`, `config/schema`, `session/set_title`,
`session/delete`, `trust/status`, `trust/decision`, `rewind/preview`,
`rewind/to`, `voice/*`, `identity/read`, `account/read`, `logLevel/read|write`,
`vibe.at_mention_inserted`, `vibe.user_rating_feedback`, `review/*`,
`connectors/list|authUrl|connect|refresh|toggle`. All are `_/`-prefixed on
the wire.

## 8. Streaming: session/update notifications

Emitted via `session_updates_for_event` (vibe/acp/session_updates.py:158) and
`replay_session_updates` (:125) for load. Variants (SDK schema lines
3641-5454; produced in session_updates.py):

- `user_message_chunk` (line 303) and `agent_message_chunk` (:309) with
  content blocks: text, image (base64 data or resource_link), resource,
  resource_link (:215-303). Live updates are text DELTAS
  (`_text_delta`, :~800: `current[len(previous):]`).
- `agent_thought_chunk` for reasoning/thinking (:315-326).
- `tool_call` (ToolCallStart, :337) and `tool_call_update` (ToolCallProgress,
  :371) with `kind` mapped from effect kind (`_TOOL_KINDS`: read/edit/delete/
  move/search/execute/think/fetch/switch_mode/other, SDK schema line 16),
  `status` pending/in_progress/completed/failed, `locations`,
  `rawInput`/`rawOutput`, and content variants incl. `diff`
  (FileEditToolCallContent with path/oldText/newText, :421-485) for
  file edits/writes, and terminal references for shell via
  tool_io.py:76-85.
- `plan` (AgentPlanUpdate, :748) from todo entries, entries with
  content/status(pending|in_progress|completed)/priority(low|medium|high);
  this is the agent "plan mode" surface (todo list), not a mode flag.
- `session_info_update` (title/updatedAt, :816).
- `available_commands_update` sent shortly after session start
  (`_send_initial_commands`, agent.py:1810-1812; commands controller).
- `config_option_update` pushed when config changes (agent.py:1814-1821).
- Usage: sent as `usage` field on PromptResponse (unstable) after each turn
  (`_send_usage_update`, agent.py:564, 733, 769, 869, 890).
- Stop reasons on PromptResponse (SDK schema.py:14
  `Literal["end_turn","max_tokens","max_turn_requests","refusal","cancelled"]`):
  `end_turn` (agent.py:900), `cancelled` on session/cancel (:872, and
  _early_stop_reason :294-303 maps INTERRUPTED->cancelled, LIMIT->
  max_turn_requests, LENGTH->max_tokens), `max_tokens` on response-too-long
  (:877). Turn errors are mapped to JSON-RPC errors instead: rate limit
  -31001, config -31002, conversation limit -31003, context too long -31004,
  refusal -31005, compaction failed -31006, invalid image -31007, images not
  supported -31008, unauthenticated -32000 (exceptions.py:31-46, 186-216).

## 9. Permission requests

- Shape: client receives `session/request_permission` with
  `{ sessionId, toolCall: { toolCallId }, options: PermissionOption[] }`
  (agent.py:915-923).
- Options built by `build_permission_options` (vibe/acp/utils.py:46-121),
  option ids from `ToolOption` (utils.py:30-38):
  - without path scopes: `allow_once` ("Allow once", kind allow_once),
    `allow_always` ("Allow for remainder of this session", kind allow_always),
    `allow_always_permanent` ("Always allow", kind allow_always),
    `reject_once` ("Deny", kind reject_once)
  - with path scopes, instead of allow_always: `allow_session_exact`,
    `allow_session_directory_recursive`, `allow_permanent_exact`,
    `allow_permanent_directory_recursive` (plus allow_once and reject_once).
- Client answers with `{ outcome: { outcome: "selected", optionId } }` or
  `{ outcome: { outcome: "cancelled" } }`. Mapping (agent.py:924-966):
  allow_once -> APPROVE; allow_always / session scopes ->
  APPROVE_FOR_SESSION; permanent scopes -> APPROVE_PERMANENTLY (with
  pathScope exact|directory_recursive); reject_once -> DENY with feedback
  "User rejected the tool call; provide an alternative plan". Cancelled
  outcome -> DENY default (decision initialized DENY, :924).
- User questions (when client supports elicitation.form) come as
  `elicitation/create` with a form schema; response content is mapped back to
  answers, `cancelled` denies (agent.py:968-997).

## 10. Cancellation and session lifecycle

Agent methods implemented by VibeAcpAgent (agent.py; SDK AGENT_METHODS):

- `initialize`, `authenticate` (section 4).
- `session/new` (548): params `cwd` (required), `mcpServers`,
  `additionalDirectories` (unstable). Response: `sessionId`, `modes`
  (approval policies as ACP modes via build_mode_state, utils.py:128-158),
  `configOptions` (mode/agent/model/thinking selects, utils.py:161-213),
  `_meta` with trust info (`_trust_meta`).
- `session/load` (573-599): params `cwd`, `sessionId`, `mcpServers`,
  `additionalDirectories`. Creates a resumed session
  (ResumeSessionIntent), pages the FULL stored history
  (`_load_complete_history`, :663-669, pages of 500 via load_before), then
  REPLAYS it as `session/update` notifications (592) before returning
  modes/configOptions like new. Unknown sessionId -> SessionNotFoundError
  code -32602 `Session not found: <id>` with data.session_id
  (agent.py:637-640; exceptions.py:78-84).
- `session/resume` (unstable, 1158-1180): if the session is not live in this
  process it is re-created via ResumeSessionIntent; returns empty response.
- `session/list` (1052-1071): params `cwd` (optional filter), `cursor`
  (ignored). Returns `sessions: [{ sessionId, cwd, title, updatedAt }]` from
  the persisted session store; title falls back to first-message preview.
- `session/fork` (1125-1139+, unstable): fork at a message id.
- `session/prompt` (813-903): params `sessionId`, `prompt[]` content blocks
  (text/image/resource/resource_link; embeddedContext+image advertised).
  Slash commands are intercepted by AcpCommandController (:829) and may
  return a PromptResponse directly without a turn.
- `session/cancel` (1000-1006): cancels the running turn; the pending
  `session/prompt` then returns `stopReason: "cancelled"` (agent.py:863-872).
- `session/close` (1009-1023): closes and removes the live session; unknown
  id -> SessionNotFoundError. `session/delete` exists as ext method
  `session/delete` (agent.py:1234).
- `session/set_mode` (1074-1082): switches approval policy (mode).
- `session/set_config_option` (1085-1122): supported ids `mode`, `agent`,
  `model`, `thinking`, `max_turns`, `max_tokens`; anything else ->
  InvalidRequestError -32602.
- Process exit: SIGTERM triggers graceful server cancel (run_acp_server
  1854-1895); when the client closes stdio the connection closes and the
  process exits (CHANGELOG 3.0.3: "vibe-acp now exits when its client stops
  it").

## 11. Session persistence / history location (respect, do not compete)

- Prompt history file: `~/.vibe/vibehistory` (HISTORY_FILE,
  _vibe_home.py line ~44; created owner-only 0600 by bootstrap_vibe_home).
- Session transcripts: `~/.vibe/logs/session/` (SESSION_LOG_DIR,
  _vibe_home.py; used as default session root by the app-server storage,
  vibe/app_server/_storage_usage/service.py:113). `session/list` and
  `session/load` read from this store via the app server.
- Logs: `~/.vibe/logs/vibe.log`, `vibe-rs.log`; ACP transcript (only if
  VIBE_ACP_LOGGING_ENABLED) at `~/.vibe/logs/acp/messages.jsonl`
  (acp_logger.py:17-18).
- Trust store: `~/.vibe/trusted_folders.toml` gates whether a cwd's
  `.vibe/config.toml` is loaded (harness_manager :113-121).
- Implication: our client must NOT maintain its own competing history; use
  `session/list` + `session/load` and let vibe-acp replay history as
  session/update notifications.

## 12. Local probes on this machine (verbatim, 2026-11-23)

Environment: linux, HOME=/home/vlad, working dir
/mnt/c/Users/Administrator/Claude_Code/opencode-acp-client. `uv` is NOT
installed (`which uv` -> not found); python3 3.13.5, node, npm present.

```
$ which vibe-acp vibe
---
/bin/bash: line 1: vibe-acp: command not found
---
/bin/bash: line 1: vibe: command not found
---
/bin/bash: line 1: vibe: command not found
---
```

(The `which` line printed nothing; the three `command not found` lines are
from `vibe-acp --version`, `vibe --version`, and `vibe acp --help`
respectively.)

```
$ ls ~/.vibe 2>/dev/null
cache
cache.toml
config.toml
connector_bootstrap_cache.json
experiment_eval_cache.json
experiment_held_eval_cache.json
locks
logs
managed_config_cache.json
trusted_folders.toml
ui_startup_config.json
vibehistory
whoami_cache.json
```

```
$ ls ~/.vibe/logs ~/.vibe/vibehistory
/home/vlad/.vibe/vibehistory

/home/vlad/.vibe/logs:
session
vibe.log
vibe-rs.log
```

Conclusion: **`vibe-acp` and `vibe` are NOT installed on this machine**
(uv missing too). A `~/.vibe` home exists (config.toml present; no `.env`
file listed) from prior Vibe usage on another surface. No credential files
were read; only names listed. Probes for `--version`/`--help` could not run;
version behavior is documented from code instead (entrypoint.py:44-46).

## 13. Version policy

- Do NOT hardcode a Vibe version. The initialize response carries
  `agentInfo.version` (agent.py:533-537); read and display it, do not gate on
  it.
- Protocol version is stable at 1: SDK pinned `agent-client-protocol==0.11.0`
  reports `PROTOCOL_VERSION = 1` and the agent echoes 1 regardless of the
  client's requested version (agent.py:485, 532). Send `protocolVersion: 1`.
- Minimum version implied by code/features (from CHANGELOG.md):
  - `session/load` + `session/list` (needed for REVISION-2 resume semantics)
    were added in **v2.2.0 (2026-02-17)** (CHANGELOG line 2697 under
    `## [2.2.0]`). Treat >= 2.2.0 as the floor if the client uses
    session/list|load; degrade gracefully (new sessions only) if
    `agentCapabilities.loadSession` is absent (it is advertised, agent.py:522).
  - ACP thinking chunks need agent-client-protocol >= 0.8.0 era (CHANGELOG
    line 2723, ~v2.x); current 3.1.4 pins SDK 0.11.0.
  - Current release at research time: 3.1.4 (2026-11-20, CHANGELOG line 8).
  - The installer auto-updates (`uv tool upgrade` / `vibe update`), and the
    CLI checks for upgrades daily (docs install-setup "Update the CLI"), so
    any pinned minimum will drift; prefer capability negotiation over version
    checks.

## 14. Technical recommendations for opencode-acp-client

1. Spawn `vibe-acp` (resolve via PATH; fall back to `command -v vibe-acp`
   semantics) with no args, cwd = project dir, stdio pipes. Never allocate a
   PTY for the protocol; stdout is NDJSON JSON-RPC only. Keep stderr drained
   and logged separately (never to the UI as protocol).
2. Speak newline-delimited JSON-RPC 2.0 on stdin/stdout; be prepared for
   multi-MB lines (embedded images; SDK buffer 50 MB).
3. Handshake: send `initialize` with `protocolVersion: 1`, `clientInfo`
  {name, version}, and `clientCapabilities`: `fs.readTextFile`/`writeTextFile`
  only if we implement them, `terminal: true` only if we implement all
  terminal/* methods, `elicitation.form` only if we can render forms,
  `_meta: {"terminal-auth": true, "browser-auth-delegated": true}` to get the
  extra auth methods. Expect `protocolVersion: 1`, `loadSession: true`,
  `sessionCapabilities {close,list,fork}`, promptCapabilities
  {image, embeddedContext, audio:false}.
4. Auth: if `authMethods` present and no stored session works, call
   `authenticate` with `browser-auth` (or delegated two-step, or `terminal`
   method `vibe-setup` which the CLIENT runs in a terminal). Handle `-32000`
   "Missing API key for <provider> provider." on session/new|prompt as the
   unauthenticated signal. Never read keyring/`~/.vibe/.env`; pass
   `MISTRAL_API_KEY` through the child env only if the user set it.
5. Implement all client-side requests listed in section 7, at minimum:
   `session/update` (all variants), `session/request_permission` (answer
   with a selected optionId; map allow/deny per section 9), and return
   proper JSON-RPC errors (-32601) for fs/*/terminal/*/elicitation if the
   capability is not advertised. Unsolicited `_/session/retrying`,
   `_/config/changed`, `_/voice/*` can be ignored safely.
6. Rendering: handle streamed text deltas (agent_message_chunk appends),
   agent_thought_chunk separately, tool_call/tool_call_update incl. `diff`
   content and terminal refs, `plan` updates, `session_info_update`,
   `available_commands_update`, `config_option_update`. PromptResponse
   stopReason: end_turn | cancelled | max_tokens | max_turn_requests |
   refusal; treat -31001..-31008 errors as user-presentable failures.
7. Lifecycle: `session/new` with cwd=project root; use `session/list`
   (optionally cwd-filtered) + `session/load` for resume (replays history as
   session/update notifications; unknown id -> -32602); `session/cancel` to
   stop a turn (prompt then resolves with stopReason cancelled);
   `session/close` on teardown; let process exit on stdin EOF / SIGTERM.
   Use `session/set_mode` / `session/set_config_option` for mode/model/
   thinking/max_turns/max_tokens.
8. Config: choose project by `session/new.cwd`; vibe-acp loads
   `<cwd>/.vibe/config.toml` only if the cwd is trusted
   (~/.vibe/trusted_folders.toml) and merges over `~/.vibe/config.toml`.
   Expose trust decisions via ext `_/trust/status` | `_/trust/decision`
   (agent.py:1243) rather than editing trusted_folders.toml ourselves.
9. Do not write to `~/.vibe` (history, logs/session, vibehistory); read
   session metadata only via `session/list`.

## 15. Compatibility problems / gotchas

1. `initialize` ignores the client's protocolVersion and always answers 1
   (agent.py:485,532): do not attempt v2 negotiation; SDK 0.11.0 has no v2.
   Newer SDKs (main branch, schema-v1.23.0) add experimental v2 - irrelevant
   while vibe pins 0.11.0, but watch for a future bump.
2. Unstable surface is enabled agent-side (`use_unstable_protocol=True`):
   session/resume, session/fork, PromptResponse.usage, elicitation, plan
   capability. These may change between Vibe releases; gate on
   agentCapabilities and tolerate absence.
3. `session/load` replays the ENTIRE history as session/update notifications
   before responding (agent.py:590-592, 663-669): clients must buffer/handle
   a burst of replayed chunks and not treat them as new live output; dedupe
   by message_id/tool_call_id if needed.
4. `session/list` ignores the `cursor` param (agent.py:1055 `del cursor`):
   no server-side pagination yet - response may grow unbounded.
5. Permission options vary by call: path-scoped approvals replace
   allow_always with 4 scope-specific option ids (utils.py:60-101). UI must
   render options dynamically, not a fixed allow/deny pair. A cancelled
   permission outcome is treated as DENY (agent.py:924).
6. If the client does not advertise `elicitation.form`, vibe-acp disables
   interactive user-input tools for the session
   (NON_INTERACTIVE_DISABLED_TOOLS, agent.py:613-617).
7. Without `fs.*`/`terminal` capabilities, the agent descriptor tells the
   harness which client tools exist (agent.py:686-710); shell execution then
   happens inside the harness (not via terminal/* requests) - do not assume
   terminal/* will be used for bash.
8. stdout purity: ACP logging to a file only when
   VIBE_ACP_LOGGING_ENABLED=1; but the bundled Rust CLI or crash paths can
   still write to stderr - never parse stderr as protocol. Startup failure
   (missing Unified Harness runtime) exits 1 with an `Error:` line on stderr
   before any protocol (entrypoint.py:138-143).
9. Auth is not enforced at initialize: an unauthenticated client gets
   authMethods and learns about missing keys only at session/new/prompt via
   -32000 (agent.py:631-636). Handle both.
10. `vibe-acp --version` exists (entrypoint.py:44-46) but `vibe acp --help`
    does not (separate binary, no acp subcommand) - do not document/probe
    `vibe acp`.
11. Project config is only loaded for TRUSTED cwd (trusted_folders.toml);
    a fresh project dir yields user-level config only until trusted -
    surface the trust prompt via `_/trust/decision`.
12. Session ids: load/resume use the STORED session id as the ACP session id
    (agent.py:647); list returns the same ids. Do not mint our own ids for
    load.
13. Env precedence: real process env beats `~/.vibe/.env`
    (vibe_schema.py:208-209); since we spawn the child, anything we put in
    the child env overrides the user's .env - only forward explicitly
    configured vars (e.g. MISTRAL_API_KEY), never inject our own keys.
14. Windows: signal handling path differs (signals.py:13-15 no-op on win32)
    and Proactor warnings are silenced (entrypoint.py:110); closing stdin is
    the reliable shutdown signal cross-platform.

## 16. Gaps / not verified

- Exact on-disk layout of `~/.vibe/logs/session/` entries (filenames per
  session) - only the directory is referenced in code
  (_vibe_home.py SESSION_LOG_DIR; _storage_usage/service.py:113); not needed
  for the client since session/list|load abstracts it.
- Whether `mcp/connect` is ever called by the ACP path: grep in vibe/acp
  found no calls; connectors are managed via ext `connectors/*` methods.
- Live wire capture of an actual vibe-acp session was not possible (binary
  not installed on this machine); all protocol claims are from pinned SDK
  0.11.0 + vibe source.
