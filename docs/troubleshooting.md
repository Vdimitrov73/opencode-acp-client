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
3 means the harness is missing when starting the TUI (or the build output is
missing in the `bin/` launcher).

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
  provider-specific flow. The error text may mention `vibe auth login`; the
  current CLI exposes setup as `vibe --setup`.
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

## Permission prompt stuck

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
- If the UI is running without an interactive listener (headless), requests are
  denied immediately rather than left hanging.

## Non-TTY mode (pipes, CI, mintty)

When stdin or stdout is not a TTY, the app does not start Ink. It prints one
status line per state change (`shell/plain.ts`) and keeps the ACP session
running. The same fallback covers a terminal that cannot process ANSI redraws
(see the legacy Windows console note below). This is a status view, not a full
interactive UI:

- Do not pipe a prompt into stdin expecting a chat; the editor and permission
  prompt need a terminal.
- For automation, use `--check` (handshake only) or drive the ACP layer from
  tests against the fake agent.
- On Windows, mintty/Git Bash without winpty cannot provide raw mode; Ink will
  fail to start and the app falls back to plain lines. Use Windows Terminal,
  PowerShell or `winpty` for the interactive UI.

## Windows notes

- Config: `%APPDATA%\opencode-acp-client` (override with an absolute
  `OPENCODE_ACP_CLIENT_CONFIG_DIR`).
- Process teardown: POSIX signals do not exist; the client runs
  `taskkill /pid <pid> /T /F` with an argument array.
- The build output `dist/cli/main.js` keeps its shebang, so `npm link` /
  `npm i -g .` work on POSIX too; on Windows use the `opencode-acp-client`
  npm shim.
- Send key: Ctrl+S on Windows. A legacy `conhost.exe` without virtual terminal
  processing reports Ctrl+Enter as a bare Enter, which the client keeps as a
  newline (as on every platform), so Windows sends with Ctrl+S (raw mode
  disables XOFF, so 0x13 arrives as a keypress). Ctrl+Enter still works where
  the terminal reports the Kitty CSI-u sequence. The editor placeholder and the
  status bar show the send key that applies; Windows Terminal, ANSICON and
  ConEmu with `ConEmuANSI=ON` are detected as ANSI-capable.
- Redraw: ink erases and rewrites lines with ANSI sequences. On a console that
  ignores them every frame is appended (repeated header/status lines,
  overlapping input), so the client detects VT support (`WT_SESSION`,
  `ANSICON`, `ConEmuANSI=ON`, or a non-`dumb` `TERM`) and starts the plain line
  renderer when support is absent. Windows Terminal is recommended. To override
  the detection, set `"tuiMode": "ink"` or `"plain"` in `config.json`; forcing
  `ink` on an unsupported console only logs a warning to the log file.
- WSL is Linux: use the Linux install instructions and the Linux config path.
  A harness installed in Windows is not visible to a WSL client unless the path
  is explicit and executable from WSL.
- If stdout looks garbled, check the terminal's raw-mode support (mintty note
  above) and whether a wrapper is injecting text on stdout.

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
invalid `logLevel` / `permissionPolicy` / `tuiMode` fail closed with the
offending field path. Fix the file or delete it to fall back to defaults.
`exePath` must be non-empty; `extraArgs` is an array of strings; timeouts are
positive integers; `tuiMode` is one of `auto`, `ink` or `plain`.
