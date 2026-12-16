# Troubleshooting

Failure paths of opencode-acp-client and what to do about them. All commands
are safe: none of them sends a model prompt except starting an interactive
session, and `--check` never does.

## First response to any failure

```sh
node dist/cli/main.js --version
node dist/cli/main.js --check
```

`--check` prints the discovery result, executable path, negotiated protocol
version, agent info, capabilities and, on failure, the agent's last stderr
lines. Exit code 0 means the handshake worked; 1 means a runtime or diagnostic
failure (`--check` uses 1 for a missing harness); 2 means a usage/config error;
3 means the build output is missing when invoked through the `bin/` launcher
(run `npm run build` first).

## vibe-acp not found

Symptom (exit 1):

```
vibe-acp not found on linux.
searched: /usr/local/bin, /usr/bin, ...
Install the official Mistral Vibe CLI:
  uv tool install mistral-vibe
  see https://docs.mistral.ai/vibe/code/cli/install-setup
Alternatively pass --vibe-acp <path> (or set OPENCODE_ACP_CLIENT_VIBE_ACP).
```

Fixes, in order:

1. Install the official CLI: `uv tool install mistral-vibe`, then authenticate
   per https://docs.mistral.ai/vibe/code/cli/install-setup. Put `vibe-acp` on
   `PATH` (`uv tool` does this).
2. Point the client at an explicit binary:
   `node dist/cli/main.js --check --vibe-acp /full/path/to/vibe-acp`
   or set `OPENCODE_ACP_CLIENT_VIBE_ACP=/full/path/to/vibe-acp`.
3. Set `exePath` in `config.json` if you want it persistent.

Discovery order: `--vibe-acp` > `OPENCODE_ACP_CLIENT_VIBE_ACP` > config
`exePath` > `PATH` > known install locations. If the file exists but is not
executable, `--check` lists it under "exists but is not executable"; fix the
mode (`chmod +x`) or reinstall.

## ACP initialize fails or protocol mismatch

Symptoms: exit 1 with `--check failed: ...`, `ACP initialize timed out after
15000ms`, `agent process exited ...`, or `agent requires ACP protocol vN`.

- Wrong executable: the path may point at `vibe` (the CLI) or a wrapper that
  prints text on stdout. Use the `vibe-acp` binary; the ACP channel must be
  JSON-RPC only.
- Version mismatch: this client supports ACP v1 only. An agent answering v2 or
  another version is closed deliberately. Install a v1-compatible harness.
- Handshake timeout: `--check` has a hard 15 s budget. A cold Python start can
  be slow on a loaded machine; retry, then check the agent's own logs.
- Crash during initialize: `--check` prints the agent's last 10 stderr lines.
  Use them; they usually name a missing runtime dependency or a broken install.
- Non-JSON stdout: treated as a fatal protocol error by design. The harness must
  not print banners to stdout.

The full client log is at `<configDir>/logs/app.log` (see "Where logs live").

## Auth missing (-32000)

Symptom: the session fails with a message like `Missing API key for ... provider`
and the client shows an instruction to run the official Vibe CLI setup.

- Authenticate with the official CLI: `vibe --setup` (or `vibe-acp --setup`),
  then follow https://docs.mistral.ai/vibe/code/cli/install-setup for the
  provider-specific flow. The client's auth error points at `vibe --setup`.
- `--check` reports advertised `authMethods` but deliberately does not
  authenticate and does not read any credential.
- This client never reads `~/.vibe`, `~/.vibe/.env`, a keyring or environment
  secrets, and never logs them. If you set `MISTRAL_API_KEY` yourself, the child
  process can inherit it only if you explicitly configure that; the client does
  not read, copy or print it.
- If auth succeeds in the CLI but not here, confirm the client is not being run
  with a different `HOME` (for example inside a container or a sandbox), since
  Vibe stores its auth under the user's home.

## Agent crash or unexpected disconnect

Symptoms: the UI shows the connection as failed; the prompt ends with an error;
`agent process exited (code 1, signal null)` appears in the log.

1. Check the client log: `<configDir>/logs/app.log` and `app.log.1`.
2. Run `--check`; it prints the stderr tail on failure.
3. Check Vibe's own logs: `~/.vibe/logs/vibe.log` (and `vibe-rs.log` if
   present). ACP message transcripts exist only when Vibe logging is enabled.
4. Re-run with the same project directory and a minimal prompt to see whether
   the crash is project-specific.
5. A crash is surfaced, not hidden: pending requests are rejected, terminals are
   released and the child is reaped. If the process survives, see below.

## Orphaned processes

The client uses a bounded ladder: close the agent's stdin, wait, SIGTERM the
process group, wait, SIGKILL the group, then sweep. On Windows it uses
`taskkill /pid <pid> /T /F`.

If a `vibe-acp` process survives after the client exits:

- Linux/macOS: `pgrep -af vibe-acp`, then `kill -TERM <pid>` and, if needed,
  `kill -KILL <pid>`. A leftover usually means the process changed its process
  group; report it with the log.
- Windows: `taskkill /PID <pid> /T /F`.
- Check that you are not running two clients against the same project (each
  spawns its own agent).
- `SIGINT`/`SIGTERM`/`SIGHUP` and uncaught exceptions route through the same
  shutdown; if the terminal itself was killed hard (`SIGKILL`), the OS closes
  the stdin pipe and the harness should exit on EOF.

## Long prompts and the prompt idle timeout

Symptom: a long turn fails with `ACP request session/prompt timed out after
<N>ms of inactivity (session ...)`, even though the agent was visibly
streaming. `session/prompt` is not under the fixed 120 s request timeout:
it fails only after `promptIdleTimeoutMs` (default 300 s) with **no**
`session/update` for that session - ongoing chunks, thoughts, tool calls
and usage updates reset the window, so long streaming turns are unbounded.

- On expiry the client sends `session/cancel` and rejects the turn; the
  provider then applies its usual poison/re-seed recovery on the next turn.
- Raise the window via `promptIdleTimeoutMs` in the client `config.json`,
  or as a provider plugin option / `vibe-agent.json` key. A prompt that
  goes silent because the agent is waiting on a permission answer counts
  the reverse request as activity at arrival; silence beyond the window
  after that still cancels the turn (by design - a stalled agent must not
  hang the session).

## Vibe asks a question but no question UI appears

Symptom: the turn shows a running `ui.ask_user_question` tool call, the
chat text says the agent needs your answer, but no question form/dock
appears in the GUI/TUI. This is the F13 upstream gap (OpenCode 2.5.1):
forms created through the plugin API are broadcast without the location
tag location-scoped clients subscribe to, so they don't pop up live
(they render when you reopen/refresh the session; answers submitted
then still resolve the elicitation if inside the grace window).

- The bridge cancels an unanswered form after 120 s (`elicitationUnseenGraceMs`
  plugin option / `vibe-agent.json` key) and resolves the elicitation as
  cancelled; Vibe then continues and restates the question in ordinary
  chat. Answer there instead of waiting for a form.
- Workaround: reopening the session inside the grace window renders the
  pending form (list hydration) and answering there resolves it normally.
- Live rendering needs a *registered* service (`opencode serve --service`,
  the embedded TUI backend, or the desktop-managed service): the bridge
  discovers it loopback+PID-verified and its forms pop up live. A plain
  `opencode serve` never registers, so the bridge falls back to the
  plugin surface above. Force either path with `elicitationTransport`.
- Native OpenCode `question` tool prompts are unaffected (created with
  location context server-side).

## Permission prompt stuck

In the provider plugin, prompts surface in OpenCode's permission UI; the
standalone `--check` has no interactive listener and requests are denied
immediately. For provider sessions:

- The default policy is ask. A prompt stays visible until you answer.
- The manager denies after 5 minutes (`DEFAULT_PERMISSION_TIMEOUT_MS`) and the
  agent receives `cancelled`, which Vibe treats as deny. You can also cancel the
  whole turn with Esc, which sends `session/cancel` and answers every pending
  request as cancelled.
- Dangerous requests (execute/edit/write/delete/move, or any session-wide or
  permanent grant) are never auto-approved, even if a future policy allows
  reads. There is no configuration value that turns them into automatic
  approvals.
- If a prompt appears stuck after a cancel, check that the turn actually ended
  in the log; a lost connection also answers pending requests as cancelled.
- If the consumer is running without an interactive listener (headless), requests are
  denied immediately rather than left hanging.

## Non-TTY mode (pipes, CI)

The standalone binary is diagnostic-only. `--check` needs no TTY: it spawns
the harness, runs the handshake over pipes, prints its report, and exits.
There is no interactive mode to fall back to, and nothing reads a prompt
from stdin.

- For automation, use `--check` (handshake only) or drive the ACP layer from
  tests against the fake agent.
- Interactive sessions are the `opencode-vibe-provider` plugin's job, inside
  OpenCode (desktop app, TUI, or `opencode serve`); terminal raw-mode
  limitations there are OpenCode's concern, not this CLI's.

## Windows notes

- Config: `%APPDATA%\opencode-acp-client` (override with an absolute
  `OPENCODE_ACP_CLIENT_CONFIG_DIR`).
- Process teardown: POSIX signals do not exist; the client runs
  `taskkill /pid <pid> /T /F` with an argument array.
- The build output `dist/cli/main.js` keeps its shebang, so `npm link` /
  `npm i -g .` work on POSIX too; on Windows use the `opencode-acp-client`
  npm shim.
- The standalone Ink TUI was removed on 2026-12-12 (send keys, plain/ink
  renderer selection and `tuiMode` no longer exist; a legacy `tuiMode` config
  key is accepted and ignored). Interactive Vibe sessions are the
  `opencode-vibe-provider` plugin's job; the standalone binary is the
  `--check` diagnostic only.
- WSL is Linux: use the Linux install instructions and the Linux config path.
  A harness installed in Windows is not visible to a WSL client unless the path
  is explicit and executable from WSL.
- The OpenCode provider plugin on Windows (`opencode-vibe-provider`):
  its `node_modules/opencode-acp-client` must be resolvable by Windows
  Node/Bun. npm 10 and 11 default to a symlink for `file:..` dependencies;
  a symlink created from WSL is a Linux LX_SYMLINK (`-> ../..`, fsutil
  reparse tag `0xA000001D`) that Windows cannot follow, so OpenCode logs
  `failed to load plugin` / `Cannot find package 'opencode-acp-client'` and
  provider `vibe-agent` never appears (a catalogue cache under
  `.config/opencode` does not prove the Windows loader worked; it may have
  been written from the WSL side). The committed
  `opencode-vibe-provider/.npmrc` sets `install-links=true`, so `npm ci` in
  the provider directory creates a real package copy; a tree installed before
  that, or with `install-links` disabled, can still hold a symlink. Re-run
  `npm ci`, or replace the link with an absolute junction, which WSL also
  follows:
  `mklink /J <plugin>\node_modules\opencode-acp-client C:\path\to\opencode-acp-client`
  (adjust the target to the repo path). The copy contains the built facade,
  so build the root first and re-run the provider install after every root
  rebuild. Do not set `install-links=false` (in `.npmrc` or on the command
  line): it forces the symlink. Delete an old
  `node_modules/opencode-acp-client` link before reinstalling. Restart the
  OpenCode desktop app/serve afterwards.
- If `--check` output looks garbled, check whether a wrapper is injecting text
  on stdout: the ACP channel must carry NDJSON only, and `--check` prints
  plain text lines.

## Where logs live

The client writes one file, never stdout:

- Linux: `$XDG_CONFIG_HOME/opencode-acp-client/logs/app.log` (default
  `~/.config/opencode-acp-client/logs/app.log`)
- macOS: `~/Library/Application Support/opencode-acp-client/logs/app.log`
- Windows: `%APPDATA%\opencode-acp-client\logs\app.log`

`OPENCODE_ACP_CLIENT_CONFIG_DIR` relocates the whole tree (absolute path, never
inside `~/.vibe`). The file is mode 0600, rotated once at 1 MiB to `app.log.1`,
and every record passes through the secret redactor. The ACP protocol stream is
separate and never logged to stdout.

Vibe keeps its own state and logs under `~/.vibe`; inspect those for
harness-side failures. The client does not read or write that directory.

Fake-agent runs write only where you point them: `FAKE_AGENT_LOG` and
`FAKE_AGENT_EVENTS`.

## Configuration errors (exit 2)

`config.json` is parsed with a strict schema: unknown keys, wrong types or an
invalid `logLevel` / `permissionPolicy` fail closed with the offending field
path. Fix the file or delete it to fall back to defaults. `exePath` must be
non-empty; `extraArgs` is an array of strings; timeouts are positive integers.
(The removed renderer's legacy `tuiMode` key is accepted and ignored.)
