# opencode-acp-client

A standalone terminal client for the official Mistral Vibe harness (`vibe-acp`),
speaking ACP v1 over stdio.

It is a **pure ACP client**: an Ink/React TUI plus the client-side protocol
plumbing the agent asks for. It has

- **no agent loop** and no tool implementations of its own;
- **no direct Mistral API calls** (no `@mistralai/*`, no API host, no API key);
- **no credential access** (never reads `~/.vibe`, a keyring, `.env` or env
  secrets, and never logs them).

`vibe-acp` is the only agent: it is spawned as a subprocess, owns the model
conversation, authentication and session storage, and talks JSON-RPC 2.0
(newline-delimited) on stdout. Mistral documents and supports using this
harness from third-party IDE clients over ACP
(https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides); this project relies
only on that documented interface.

The same ACP core also runs headlessly inside OpenCode as the plugin tool
`delegate_to_mistral_vibe` (see "OpenCode plugin" below).

Status: version 0.1.0, ACP v1 only. `--check` has been verified against
`vibe-acp` 3.1.2 on Linux (see `docs/research/vibe-check-output.md`). A live
interactive session that sends a model prompt has **not** been run (it requires
explicit user authorization and is billable).

## Requirements

- Node.js >= 20 (verified with Node 20.19.2, npm 9.2.0).
- The official Vibe CLI, installed and authenticated, providing `vibe-acp`
  (discovery checks `PATH` and the usual uv/pip install locations):
  - install: `uv tool install mistral-vibe`
  - authenticate: `vibe --setup` (or `vibe-acp --setup`), following
    https://docs.mistral.ai/vibe/code/cli/install-setup
- A project directory you want the agent to work in.

The client does not read or manage Vibe credentials. If Vibe is not
authenticated, the harness answers `-32000` and the client tells you to run the
official setup.

## Install

```sh
npm install
npm run build
node dist/cli/main.js --check
```

Run the app from the repository:

```sh
node dist/cli/main.js /path/to/project
# or: npm run dev -- /path/to/project   (build + run)
# or: node bin/opencode-acp-client.js /path/to/project
```

Local link (after `npm run build`):

```sh
npm link
```

`package.json` maps the `opencode-acp-client` bin to `dist/cli/main.js`, and the
source entry point starts with `#!/usr/bin/env node`, which `tsc` preserves in
the build output. A POSIX symlink created by `npm link` / `npm i -g .` therefore
runs directly after `npm run build`:

```sh
npm i -g .
opencode-acp-client --check
```

On Windows, npm generates a `.cmd` shim that runs the target through node.
Without a global install, invoke `node dist/cli/main.js` (or
`node bin/opencode-acp-client.js`) explicitly.

## Quick start

```sh
uv tool install mistral-vibe
vibe --setup                         # authenticate once, official CLI
vibe-acp --version

cd /path/to/opencode-acp-client
npm install
npm run build
node dist/cli/main.js --check        # non-billable ACP handshake
node dist/cli/main.js /path/to/project
```

`--check` output on a working install looks like:

```
opencode-acp-client --check
platform: linux
project: /repo/opencode-acp-client
executable: /home/user/.local/bin/vibe-acp
discoverySource: known-location
protocolVersion: 1
agentInfo.name: @mistralai/mistral-vibe
agentInfo.version: 3.1.2
agentCapabilities: {"loadSession":true,...}
clientCapabilities: {"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}
supportedFeatures: prompt.embeddedContext, prompt.image, session.close, session.list, session.load
authMethods: browser-auth (reported only; --check does not authenticate)
result: ok
```

`--check` only spawns the harness, performs the ACP `initialize` handshake, and
shuts it down. It never calls `session/new` or sends `session/prompt`.

## Usage

```
opencode-acp-client [projectDir] [options]

  projectDir            Project directory (default: current directory).
  --check               Non-billable diagnostic: discover vibe-acp, complete
                        initialize, print protocol version, agent info and
                        capabilities, then shut down.
  --vibe-acp <path>     Harness executable (or OPENCODE_ACP_CLIENT_VIBE_ACP).
  -- <args...>          Append the remaining argv to the agent, verbatim.
  -h, --help            Show help and exit.
  -V, --version         Show the version and exit.
```

Executable precedence: `--vibe-acp` > `OPENCODE_ACP_CLIENT_VIBE_ACP` > config
`exePath` > `PATH` > known install locations.

Exit codes: `0` success / diagnostic ok; `1` runtime or diagnostic failure
(`--check` reports a missing harness as 1); `2` usage or configuration error;
`3` harness not installed when starting the TUI, or build output missing in the
`bin/` launcher.

Interactive keys:

| Key | Action |
| --- | --- |
| Enter | Insert a newline (never sends) |
| Ctrl+Enter | Send, where the terminal reports it distinctly (Kitty protocol, e.g. kitty/WezTerm/Ghostty, `TERM=...-kitty`) |
| Ctrl+S | Send on every platform; the documented send key on Windows |
| Esc | Cancel the running turn (or clear the draft when idle) |
| Ctrl+C | Clear the draft |
| Ctrl+Q or `/quit` | Quit |
| Up/Down | Prompt history |

A legacy Windows console (conhost) folds Ctrl+Enter into a bare Enter, so on
Windows the send key is Ctrl+S; Windows Terminal is recommended and is detected
as ANSI-capable. When the console cannot process ANSI redraws, the app starts
the plain line renderer instead of Ink (force either mode with `tuiMode` in
`config.json`: `auto` (default), `ink` or `plain`).

When stdout/stdin are not a TTY (pipes, CI) or the console has no ANSI
support, the app prints one status line per state change instead of rendering
Ink. See `docs/troubleshooting.md`.

## How it works

The CLI resolves the project directory, spawns `vibe-acp` with an argument array
and a filtered environment, and exchanges ACP v1 JSON-RPC over the child's
stdio. A pure reducer turns `session/update` notifications into an immutable
view model; Ink renders that model. Agent-initiated work (`fs/*`, `terminal/*`,
`session/request_permission`) is served by the client inside a project-root
jail, with interactive approval by default. Full design:
[docs/architecture.md](docs/architecture.md).

## OpenCode plugin (delegate_to_mistral_vibe)

The ACP core (`src/vibe/`, exported as `opencode-acp-client/vibe`) has two
consumers: (A) the standalone CLI/TUI documented above, and (B)
`opencode-plugin/`, an OpenCode v2 server plugin that registers one tool,
`delegate_to_mistral_vibe`. A tool call spawns `vibe-acp` for the calling
session's workspace, surfaces every Vibe permission through OpenCode's native
prompt (one-time approval only) and returns a structured report whose status
comes from the ACP prompt result, never from a process exit code.

A second plugin package, `opencode-vibe-provider/`, goes further: it
registers Vibe as a native OpenCode provider (`vibe-agent`) so every model
alias `vibe-acp` advertises is selectable like any other OpenCode model
(`vibe-agent/<alias>`, thinking levels as variants) with no delegation
prompt needed. Discovery and calls follow the same permission bridge rules.
Details and limits: [docs/vibe-provider.md](docs/vibe-provider.md).

While a delegation runs, a **Vibe Live Activity** panel can show its progress in
the OpenCode TUI: lifecycle status, current activity, plan, live assistant text,
tools and capped diffs, informational permissions, usage and the final summary.
It opens once per matching session by default (`options.autoOpen: false`
disables that) and toggles with `/vibe-activity` or `ctrl+shift+v`
(`options.keybind` overrides the key). The panel is read-only: it never spawns
Vibe, never approves anything, and closing it never cancels the delegation.
Details: [docs/vibe-live-activity.md](docs/vibe-live-activity.md).

Supported: **any OpenCode v2 with the V2 plugin API (`@opencode/plugin@^2.0.0`)**.
The V1 plugin API and any v3+ runtime are out of scope. Both of the user's
connections are targets: the Windows host and the Debian WSL instance.
Installing it is a user action - build
both packages, back up `~/.config/opencode/opencode.json`, add one `plugins`
entry, verify headlessly, restart - and no task in this repository writes your
OpenCode config.

Vibe's own builtin tools are not sandboxed by this client or by the plugin: in
Vibe local mode they run inside the Vibe process, not through the ACP handlers
(F2, see [SECURITY.md](SECURITY.md)). Install steps, usage, result schema,
troubleshooting and the warned manual live test:
[docs/opencode-plugin.md](docs/opencode-plugin.md). Trust boundary:
[docs/plugin-security.md](docs/plugin-security.md).

## Testing

```sh
npm run unit          # headless unit tests
npm run integration   # full flows against tests/fake-agent
npm test              # both, sequentially
```

Fake-agent-first rule: every development step and every regression test runs
against the deterministic fake ACP agent under `tests/fake-agent` (no network,
no credentials, no model). The real harness is used only for `--check` or an
interactive session the user explicitly authorized.

Manual fake-agent run:

```sh
FAKE_AGENT_LOG=/tmp/fake.jsonl FAKE_AGENT_EVENTS=/tmp/events.jsonl \
  node tests/fake-agent/fake-agent.mjs --scenario stream
```

See [tests/fake-agent/README.md](tests/fake-agent/README.md) for scenarios and
environment variables, and [docs/development.md](docs/development.md) for the
workflow.

## Security

- Subprocess lifecycle with a bounded shutdown ladder and process-group kill;
  no orphaned agents.
- Filesystem and terminal requests are confined to the project root
  (symlink-safe) with read/write byte caps.
- Permissions default to ask; dangerous or session-wide grants are never
  auto-approved; timeouts deny.
- Credentials are never read, copied or logged; the child gets an allowlisted
  environment.
- No network server, no direct Mistral API, no shell string execution.
- Enforced by the dependency allowlist, ESLint rules and `npm run
  audit:mandate`.

Details and limitations: [SECURITY.md](SECURITY.md).

## Logs and configuration

The client owns a platform config directory outside `~/.vibe`:

- Linux: `$XDG_CONFIG_HOME/opencode-acp-client` (default
  `~/.config/opencode-acp-client`)
- macOS: `~/Library/Application Support/opencode-acp-client`
- Windows: `%APPDATA%\opencode-acp-client`

`config.json` and `logs/app.log` live there; `OPENCODE_ACP_CLIENT_CONFIG_DIR`
overrides the whole tree (absolute paths only, never inside `~/.vibe`). The log
is file-only and redacted; it is never written to stdout. Vibe keeps its own
logs under `~/.vibe/logs`.

## Limitations

- Protocol v1 only. A v2 answer closes the connection with an explicit error.
- No authentication UI: authenticate with the official Vibe CLI.
- No session resume/fork/delete/config-option UI in the CLI/TUI (the OpenCode
  plugin accepts an optional per-call `model` alias instead); `session/load`
  and `session/list` are used only when the agent advertises them.
- Live model prompts through the plugin: one read-only delegation has run
  (2026-12-11, completed `end_turn`); multi-turn standalone sessions, write
  delegations and per-call `model` selection have not run live. The fake
  agent covers protocol behavior.
- Windows and macOS behavior is implemented and unit-tested but was not
  exercised on those hosts during development.
- Global bin installation requires `npm run build` first; the bin is a compiled
  `dist/cli/main.js`, not the TypeScript source.

## License

No license file or `license` field is present in this repository yet. Add one
before redistributing or publishing the package.
