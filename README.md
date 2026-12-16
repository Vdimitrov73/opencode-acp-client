# opencode-acp-client

A headless diagnostic CLI and shared ACP facade for the official Mistral Vibe
harness (`vibe-acp`), speaking ACP v1 over stdio. Interactive use lives in
the `opencode-vibe-provider` OpenCode plugin (see below); the standalone
binary provides the non-billable `--check` handshake diagnostic.

It is a **pure ACP client**: the client-side protocol plumbing the agent
asks for, with no UI of its own. It has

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

The same ACP core runs inside OpenCode as the `vibe-agent` provider
(`opencode-vibe-provider/`, see below).

Status: version 0.1.1, ACP v1 only. `--check` has been verified against
`vibe-acp` 3.2.2 on Linux (see `docs/research/vibe-check-output.md`). Live
provider turns (including model switching and thinking-variant selection)
were verified on Windows and WSL in December 2026; evidence in
`docs/qa/final-qa-report.md`. Linux/WSL is the verified platform; Windows
native paths are best-effort and macOS is unit-tested only (see
`docs/troubleshooting.md`).

## Distribution and components

This repository is installed from its Git checkout only; it is not published
to npm. Do not run `npm install opencode-acp-client`: the npm package with that
name is an unrelated project. Both package manifests are marked `private` and
the provider depends on the local root package through `file:..`. See
[docs/distribution.md](docs/distribution.md) for the source-only release
process and the comparison with a future independent npm release.

- **Diagnostic CLI** (`src/cli/`): run `node dist/cli/main.js --check` (or
  `opencode-acp-client --check` via `npm link` / `npm i -g .`) for the
  non-billable ACP handshake diagnostic.
- **Shared facade** (`src/vibe/`): exported as `opencode-acp-client/vibe` and
  consumed by the provider from this checkout through its local `file:..`
  dependency. It is not a separately published npm package.
- **OpenCode provider** (`opencode-vibe-provider/`): a private OpenCode v2
  plugin registered by absolute checkout path. Its packed tarball is an
  internal paired artifact, not an independently installable npm package.

See [CHANGELOG.md](CHANGELOG.md) for release notes and
[CONTRIBUTING.md](CONTRIBUTING.md) for development guidelines.

## Requirements

- Node.js >= 20 for the CLI and shared facade. Verified with Node 20.19.2 and
  22.24.0, and npm 9.2.0, 10.8.2 and 11.21.3.
- Node.js >= 22.19.0 for the OpenCode provider (verified with Node 22.24.0).
  Its OpenCode v2 host SDK (`@opencode/plugin` -> `@opencode/util` ->
  `@effect/platform-node` -> `undici` 8) declares that floor, so the provider
  is not supported on Node 20.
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

Install only from a Git checkout (or a clone of a tagged release). Do not run
`npm install opencode-acp-client`: that registry name belongs to a different
project.

From a checkout of this repository, install and build both packages:

```sh
npm run setup
node dist/cli/main.js --check
```

`npm run setup` runs `npm ci` and `npm run build` at the root, then the same
install and build in `opencode-vibe-provider/`. The committed
`opencode-vibe-provider/.npmrc` sets `install-links=true`, so a plain
`npm ci` copies the built facade instead of linking to the checkout. The
two-package layout is intentional; there are no npm workspaces.

The individual commands are:

```sh
npm ci
npm run build
node dist/cli/main.js --check
```

Run the diagnostic from the repository:

```sh
node dist/cli/main.js --check
# or: node bin/opencode-acp-client.js --check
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
npm ci
npm run build
node dist/cli/main.js --check        # non-billable ACP handshake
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
agentInfo.version: 3.2.2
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
`3` build output missing in the `bin/` launcher.

There is no interactive mode: invoking the binary without `--check` is a
usage error (exit 2). The standalone Ink TUI and the
`delegate_to_mistral_vibe` OpenCode plugin were removed on 2026-12-12;
interactive Vibe sessions are the `opencode-vibe-provider` plugin's job.
See `docs/troubleshooting.md` for the Windows/WSL module-link note.

## How it works

The CLI resolves the project directory, spawns `vibe-acp` with an argument array
and a filtered environment, and exchanges ACP v1 JSON-RPC over the child's
stdio. The shared facade (`src/vibe/`, exported as `opencode-acp-client/vibe`)
owns process/session/permission management for both the diagnostic and the
provider plugin. Agent-initiated work (`fs/*`, `terminal/*`,
`session/request_permission`) is served inside a project-root jail when the
consumer enables those handlers; the provider keeps Vibe's native tools and
routes permissions through OpenCode. Full design:
[docs/architecture.md](docs/architecture.md).

## OpenCode provider (vibe-agent)

`opencode-vibe-provider/` registers Vibe as a native OpenCode provider
(`vibe-agent`) so every model alias `vibe-acp` advertises is selectable like
any other OpenCode model (`vibe-agent/<alias>`, thinking levels as variants)
with no delegation prompt needed. It keeps persistent per-session Vibe
sessions with incremental delivery, recovery, and an optional host-tools
bridge (off by default) that exposes OpenCode tools to Vibe over a local
IPC socket. Discovery and calls follow the permission bridge rules.
Details and limits: [docs/vibe-provider.md](docs/vibe-provider.md).

Supported: **any OpenCode v2 with the V2 plugin API (`@opencode/plugin@^2.0.0`)**.
The V1 plugin API and any v3+ runtime are out of scope. Both the Windows host
and the Debian WSL instance are targets (Linux/WSL verified; Windows
best-effort, see Limitations). Installing it is a user action:

```sh
npm ci && npm run build                              # root facade
cd opencode-vibe-provider
npm ci && npm run build                              # provider plugin
```

The committed `opencode-vibe-provider/.npmrc` sets `install-links=true`, so
npm copies the `file:..` facade into the provider's `node_modules` instead of
linking to the checkout on every npm version (npm 10 and 11 otherwise default
to a symlink). The copy includes the built `dist/` directory, so build the
root first, and re-run the provider install after every root rebuild. On
Windows and WSL the copy (or an absolute junction) is required because a Linux
symlink created from WSL is not resolvable by Windows Node/Bun; see
[docs/troubleshooting.md](docs/troubleshooting.md), "Windows notes".

Then back up `~/.config/opencode/opencode.json`, add one `plugins` entry
pointing at the absolute path of `opencode-vibe-provider/` (full snippet in
[opencode-vibe-provider/README.md](opencode-vibe-provider/README.md)), verify
headlessly (`npm test` in the provider package), and restart OpenCode. The
former `opencode-plugin/` delegate package
(`delegate_to_mistral_vibe` tool plus Live Activity panel) was removed on
2026-12-12; delete its `plugins` entry if still present. No task in this
repository writes your OpenCode config.

Vibe's own builtin tools are not sandboxed by this client or by the provider:
in Vibe local mode they run inside the Vibe process, not through the ACP
handlers (F2, see [SECURITY.md](SECURITY.md)).

## Testing

```sh
npm run unit          # headless unit tests
npm run integration   # full flows against tests/fake-agent
npm test              # both, sequentially

cd opencode-vibe-provider && npm test   # provider unit, fake-agent and
                                        # real-server loading suites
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
- The standalone CLI is diagnostic-only (`--check` handshake; no session
  UI). Persistent sessions, resume/fork/rewind and model/thinking selection
  are provider-plugin features built on the same facade.
- Linux/WSL is the verified platform. Windows (native) provider operation
  was live-verified in December 2026 (see `docs/qa/`) but native paths
  remain best-effort until independently tested; macOS paths are
  unit-tested only.
- Global bin installation requires `npm run build` first; the bin is a compiled
  `dist/cli/main.js`, not the TypeScript source.

## Repository layout

```
src/vibe/          shared ACP facade (opencode-acp-client/vibe)
src/cli/           diagnostic CLI (--check)
src/{core,acp,process,session,state,permissions,config,logging}/
                   ACP core modules behind the facade
opencode-vibe-provider/  OpenCode vibe-agent plugin (own package + lockfile)
tests/fake-agent/  deterministic ACP peer for every test suite
docs/              architecture, distribution, provider, troubleshooting, QA record
docs/archive/      archived removed-component design history
```

## License

The root package and CLI are MIT licensed; see [LICENSE](LICENSE).
Supplementary attribution is in [NOTICE](NOTICE). Parts of the provider
plugin are adapted from PVLPM/opencode-vibe-agent under MIT; the provider
ships its own [LICENSE](opencode-vibe-provider/LICENSE) and
[NOTICE](opencode-vibe-provider/NOTICE).
