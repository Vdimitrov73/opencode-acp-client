# Security model

opencode-acp-client is an ACP client and terminal UI for the official Mistral
Vibe harness (`vibe-acp`). It is not an agent, a sandbox or a credential store.

## Scope and trust model

- The client trusts `vibe-acp` to be the official harness, installed by the
  user. It talks to it over stdio using ACP v1 JSON-RPC.
- The agent is not sandboxed by this client. It runs with the user's
  privileges, can read what the user can read, and can spawn processes inside
  the project. The client constrains the requests the agent routes through it
  (files and terminals), not the agent process itself; in Vibe local mode the
  agent's builtin tools do not route through the client at all (see "Security
  boundary: agent-side tool execution (Vibe local mode)").
- All agent-authored content (text, paths, commands, output, Markdown) is
  untrusted. It is rendered as text with sanitization, never as HTML and never
  passed to a shell.
- Credentials belong to Vibe. The client never handles them.

## Subprocess lifecycle

- `vibe-acp` is spawned with `node:child_process.spawn`, an absolute executable
  and a literal argument array. `shell` is always false, so no command string
  exists and no shell interpolation is possible.
- stdin/stdout carry ACP NDJSON only. Nothing else in the program writes to the
  child's stdin, and the TUI never writes protocol bytes to stdout.
- Shutdown ladder, bounded and idempotent: close stdin, wait 1000 ms, SIGTERM
  the process group, wait 1000 ms, SIGKILL the group, wait 500 ms, then an
  orphan sweep and a bounded pipe drain (250 ms default; 150 ms in the app).
- posix children are spawned `detached: true` and killed with
  `process.kill(-pid, sig)`, so shells and other descendants die with the agent.
  Windows uses `taskkill /pid <pid> /T /F` via an argument array.
- `SIGINT`, `SIGTERM`, `SIGHUP` and normal process exit route through the same
  shutdown. Live handles are force-killed on the final guard. Uncaught
  exceptions use Node's default handling; startup and runtime errors are caught
  by the CLI/app and still run the stop sequence.
- A startup timeout (30 s by default, 15 s in `--check`) still runs the ladder;
  a timed-out spawn cannot leave a running child.
- After the child exits, pipe draining is bounded; a descendant holding a pipe
  open cannot hang the client.

## Filesystem path jail

`fs/read_text_file` and `fs/write_text_file` are served only inside the project
root set:

- Roots are the session cwd plus optional additional directories, resolved with
  `realpath` when the client starts.
- Every request is re-validated at use time: absolute path, no NUL bytes,
  resolved against a root, then `realpath`-checked. The resolved target must be
  a root or below it. Comparison is case-folded on Windows and macOS.
- A symlink inside the root that points outside is rejected. A missing file is
  checked through its real parent; the client never creates directories.
- Reads are capped at 1 MiB, writes at 5 MiB; directories and non-regular files
  are rejected. Violations return JSON-RPC `-32602`.
- Terminal working directories use the same jail and must be existing
  directories.

## Terminal execution

- `terminal/create` spawns the requested command with an argv array,
  `shell: false`, a jailed cwd and a filtered environment. No PTY is allocated.
- Output is held in a 256 KiB per-terminal buffer and truncated at a character
  boundary according to `outputByteLimit`.
- Permission gating: terminal/file actions surface through
  `session/request_permission`. The default policy is ask. Dangerous requests
  (tool kinds `execute`, `edit`, `write`, `delete`, `move`, or any option that
  grants a session-wide or permanent scope) are never auto-approved. An
  unanswered request is denied after 5 minutes; `cancelled` is a deny on the
  Vibe side. With no interactive listener, requests are denied immediately.
- `terminal/kill` sends SIGTERM, then SIGKILL after a 500 ms grace; `release`
  kills a running terminal, invalidates its id and is idempotent. All terminals
  are released on session close, shutdown and connection loss.

## Security boundary: agent-side tool execution (Vibe local mode)

The path jail and the terminal handlers above constrain only what the agent
routes through this client. They do not constrain the agent's own tools.

- `vibe-acp` is a separate process. In its local mode (verified against vibe
  3.1.2, 2026-11-24) it executes its own builtin tools - `file_system.read_file`,
  `file_system.edit`, `file_system.bash` and the rest - inside the Vibe process,
  with direct filesystem and process access as the user who started it.
- `src/acp/path-guard.ts` and `src/acp/terminal.ts` apply only to ACP reverse
  requests: `fs/read_text_file`, `fs/write_text_file` and `terminal/*`. In vibe
  3.1.2 local mode the harness does not send those requests for its builtin
  tools. Live evidence: in `docs/review/live-phase2.json` the model edited
  `hello.txt` and ran a command while `fsWrites=[]` and `terminalCreates=0`;
  vibe's session log for that turn names `file_system.read_file`,
  `file_system.edit` and `file_system.bash`. On win32 the same run recorded
  `acpTerminalObserved=false` (`docs/review/live-phase4.json`).
- Therefore the client's path jail does not constrain Vibe's own tool
  execution. The control point for agent-side operations is Vibe's own
  permission system (`session/request_permission`), which this client surfaces
  interactively: the default policy is ask, dangerous operations (tool kinds
  `execute`, `edit`, `write`, `delete`, `move`, or any session-wide or permanent
  grant) are never auto-approved, an unanswered request is denied after 5
  minutes, and a `cancelled` answer is a deny on the Vibe side. The client never
  grants a permission silently and has no auto-approval mode.
- The client cannot sandbox the agent process. That limitation is also recorded
  in the audit's remaining risks. Host-level protection - OS account and
  filesystem permissions, Vibe's own configuration and allow/deny settings, and
  running in a container or VM if needed - is the user's responsibility, not
  this client's.
- Details: `docs/review/real-vibe-compatibility-audit.md` finding F2 and the
  security observations in section 7; evidence
  `docs/review/live-phase2.json` and `docs/review/live-phase4.json`.

## Credential isolation

- The client never opens `~/.vibe`, `~/.vibe/.env`, `~/.vibe/logs`, a keyring
  (`keytar`, `libsecret`, `secret-tool`), or any OS secret store. It has no
  authentication flow and never prompts for a key.
- Config and log paths are resolved from the platform directories and refuse
  any location inside `<home>/.vibe` (`src/config/paths.ts`).
- The child environment is an allowlist: HOME, PATH, SHELL, TERM, TMPDIR, USER,
  LOGNAME, LANG/LC_*, TZ and XDG_* on POSIX; the platform shims on Windows;
  plus explicit caller overrides. Arbitrary parent variables, including
  credential-shaped ones, are dropped. Terminal children use the same allowlist
  and additionally drop names matching `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH`.
- The client does not read `MISTRAL_API_KEY`, and it is not on the child
  environment allowlist, so it is not inherited implicitly. There is no config
  option that forwards it; only explicit in-process overrides (used by tests)
  can add a variable. Vibe's own `.env` precedence is Vibe's concern.
- Every log record is redacted before serialization: `Bearer` tokens,
  `Authorization` headers, `key=value` secrets, `sk-` keys, long hex strings and
  the literal values of sensitive-looking environment variables. Values are
  held in memory only to scrub them, never written.
- `--check` reports advertised `authMethods` but never authenticates and never
  reads a credential.

## No network server, no direct Mistral API

- The program never calls `listen()`, never opens a port, and never serves HTTP
  or WebSocket. There is no listening socket.
- There is no direct Mistral API usage: no `@mistralai/*` import, no
  `api.mistral.ai` or other Mistral API host, no API-key handling. Model traffic
  exists only inside `vibe-acp`.
- Enforced at build time by:
  1. the dependency allowlist and manifest checks in
     `scripts/audit-mandate.mjs`;
  2. ESLint `no-restricted-imports` / `no-restricted-syntax`: Mistral SDKs,
     keyring modules, network modules, shell execution and
     `process.env.MISTRAL_API_KEY` reads;
  3. `npm run audit:mandate`, which scans `src/`, `tests/`, `scripts/` and
     `bin/` for forbidden hosts, SDKs, key handling, credential stores, shell
     execution and network modules, and exits non-zero on any hit.

## `--check` is prompt-free

`--check` discovers the executable, spawns it, performs the ACP `initialize`
handshake, prints the negotiated version, agent info, capabilities and auth
methods, then shuts down. It never sends `session/new`, never sends
`session/prompt`, never authenticates, and is bounded by a 15 s timeout.
Integration tests assert the zero-prompt property from the fake agent's request
log.

## Log handling

- One file: `<configDir>/logs/app.log`, created with mode 0600 (best effort on
  Windows), rotated once at 1 MiB to `app.log.1`.
- No environment dumps, no credential values, redaction before serialization.
- The log is never written to stdout or stderr; the ACP protocol stream and the
  TUI screen are unaffected by logging.
- Crash diagnostics include versions, capability state and the child's stderr
  tail, not secrets.

## Known limitations

- The agent is not sandboxed. It runs as the user and can perform actions
  outside the client's fs/terminal handlers using its own code and permissions.
  The path jail only constrains requests routed through ACP; in Vibe local mode
  the agent's builtin tools bypass it entirely (see "Security boundary:
  agent-side tool execution (Vibe local mode)").
- Hard links inside the project cannot be distinguished from regular files by
  path, so they are not blocked. The jail is path-based.
- Permission approvals are a UI-level control. They depend on the harness
  honoring `session/request_permission`; a malicious or broken agent could act
  without asking. Run only the official harness from a trusted install.
- `permissionPolicy` accepts only `"ask"`. There is no auto-approval mode.
- Config and log permissions rely on POSIX mode bits; on Windows they are
  best-effort.
- No code signing, reproducible-build attestation or update channel exists yet.
- No live multi-turn session against the real harness has been security-tested;
  the fake agent covers protocol behavior and the real `--check` covers the
  handshake. No independent audit has been performed.
- A hostile project checkout can contain files that the agent reads or executes
  once the user approves. Treat the project directory as untrusted input.

## Reporting a security issue

Do not open a public issue with exploit details, credentials or full logs.
Report privately to the maintainer of this repository (for example a private
security advisory on the hosting platform) with:

- client version (`node dist/cli/main.js --version`), OS, Node version;
- the observed behavior and a minimal reproduction;
- relevant redacted log lines and the fake-agent scenario, if applicable.

Never include API keys, tokens or the contents of `~/.vibe`.

## OpenCode plugin (delegate_to_mistral_vibe)

`opencode-plugin/` exposes the same ACP core to OpenCode as the tool
`delegate_to_mistral_vibe`. It adds no agent loop, no model routing, no network
server, no shell-string execution and no credential access. The full statement,
with source citations, is `docs/plugin-security.md`; operator documentation is
`docs/opencode-plugin.md`.

- F2 is unchanged and extended, never weakened: Vibe 3.1.2 local mode runs its
  own builtin tools (`file_system.read_file`, `file_system.edit`,
  `file_system.bash`, ...) inside the Vibe process under the OS permissions of
  the user. The ACP `fs/*` and `terminal/*` handlers are not invoked for them,
  and neither the path jail nor the plugin's session-workspace containment
  sandboxes them. The control point is Vibe's own permission system, surfaced
  through the plugin's bridge.
- Permission bridge: every Vibe `session/request_permission` reaches the
  OpenCode user through the native permission prompt. The answer is capped at
  the request's own one-time (`allow_once`-class) option, never `allow_always`,
  session, permanent or path-scoped; `save: []` is sent on every assert so
  nothing is persisted; an ACP tool kind the mapping does not know is denied
  without prompting; deny, abort, timeout (300000 ms, unref'd), a missing
  one-time option or a broken assert answer `cancelled`, which Vibe reads as
  deny. There is no auto-approval mode.
- Workspace boundary: the cwd is the OpenCode session's
  `location.directory`, validated, `realpath`-resolved and containment-checked.
  An optional `cwd` must stay inside it, and a symlink that escapes is
  rejected. The plugin-instance directory is never used, and any failure fails
  the call closed.
- Child environment: the `buildChildEnv` allowlist only, plus explicit
  overrides. No credential-shaped variables and no `MISTRAL_API_KEY`; the
  plugin never opens `~/.vibe`, `~/.vibe/.env`, a keyring or an OS secret store.
- Untrusted output: Vibe-authored text is sanitised, capped and returned as
  data. It is never executed, never parsed as instructions and never used as a
  status source; status comes from the ACP prompt result, the abort signal and
  the execution timer, never from a process exit code. Verified file changes
  are kept apart from Vibe's unbacked claims.
- Lifecycle: one `vibe-acp` per invocation, disposed in a `finally`. The plugin
  registers a single exit-only reap guard (`installReapOnlyGuard`), no signal
  handlers, and never mutates the host's `process.exitCode`.
- Concurrency defaults to 1; each additional slot is another harness process.
- Approval decisions and Vibe's own allow/deny configuration remain the user's
  responsibility, exactly as stated in the sections above. The plugin does not
  sandbox the agent, does not store credentials and does not bypass approvals.

## Vibe Live Activity panel (opencode-acp-client.vibe-activity)

The plugin's TUI entry renders a live, read-only view of a running delegation in
OpenCode's `session.panel`. It adds a display surface, not authority:
`/vibe-activity` (default bind `ctrl+shift+v`, `options.keybind` override) only
opens or releases the panel, and closing it never cancels the delegation. The
TUI entry imports no Vibe facade, no process module and no network module; it
cannot spawn `vibe-acp` and never touches ACP. Supported: any OpenCode v2 with
the V2 plugin API, on both the Windows host and the Debian WSL connection.
Operator documentation: `docs/vibe-live-activity.md`.

- **No thought content, globally.** `agent_thought_chunk` text is never read by
  the activity mapper (`src/vibe/activity.ts`), which emits only
  `reasoning_activity { active }`; the RPC schema gives that variant exactly
  `{ active }` with `additionalProperties: false`, so text cannot travel. The
  plugin's `context.progress` status shows the fixed neutral `Reasoning` and
  never the chunk text. No event, log line, RPC payload or disk write carries
  thought content, in either the standalone client's activity path or the
  plugin. The only place thought text is still rendered is the pre-existing
  standalone Ink client's own conversation view, which predates this feature
  and is outside the OpenCode activity surface.
- **Two sanitization layers.** Layer 1 in the core mapper, before `onActivity`,
  applies `SecretRedactor` (Bearer/Authorization headers, `key=value` secrets,
  `sk-` keys, 32+ hex blobs, sensitive environment values held in memory only),
  strips ANSI/OSC/CSI and control characters, and caps every string
  surrogate-safely, the agent-supplied identifier fields included. Layer 2 in
  the plugin store at append, before the ring and before emit, rebuilds each
  event from its declared fields and applies that full pass to anything layer 1
  did not mark; for an event carrying the facade's non-enumerable marker it
  re-applies only the caps, because the marker means layer 1 already did the
  rest. The store never holds unsanitized payloads and the marker cannot be
  serialized onto the wire, so a future core regression cannot put unsanitized
  content on the wire: an unmarked event always takes the full layer-2 pass.
  Both paths are pinned to byte-identical output by the equivalence tests
  (`docs/architecture.md` section 2.3).
- **Broadcast honesty.** RPC events in every verified OpenCode v2 release are
  delivered to every client connected to the same `opencode serve` instance. There is no
  per-session or per-location server-side scoping of `rpc.*` events, and the
  optional `?location=` query is routing, not authorization. `invocationId` and
  `opencodeSessionID` are render filters, not access control: any client that
  subscribes to `rpc.opencode-acp-client.vibe-activity.activity` receives the
  same payloads. Safety rests on content - no thought text, no credentials after
  redaction, capped payloads only - not on restricting delivery.
- **Bounded, memory-only.** 200 events per invocation, 15 minutes retention for
  closed invocations (unref'd sweeper), at most 50 tracked invocations, a 32 MiB
  total store budget, and self-capped payloads (text/delta/message 4000, diff
  20000 combined, title 200, message 1000, plan 100 x 500). Payloads are never
  written to disk: no `storage.store`, no filesystem writes, no transcripts;
  `storage.memory` is used only for ephemeral UI state.
- **Permissions remain the bridge's.** The panel lists
  `permission_requested/approved/rejected/timed_out` as information only and
  offers no approve or deny action. Every request still reaches OpenCode's
  native prompt with `save: []` and at most a one-time approval, as described
  above; the panel grants nothing and never auto-approves.
- **F2 unchanged.** Vibe 3.1.2 local mode runs its own builtin tools inside the
  Vibe process under the OS permissions of the user. Neither the ACP path jail
  nor the session-workspace containment sandboxes them, and the activity panel
  does not either; it is a display surface. Do not read the panel as a sandbox
  indicator, and do not describe a delegation as sandboxed.
