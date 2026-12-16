# opencode-acp-client

Mistral Vibe as a native OpenCode provider, plus the shared ACP client that
backs it and a non-billable diagnostic CLI for the official Vibe harness
(`vibe-acp`).

`opencode-vibe-provider/` registers Vibe as the OpenCode provider `vibe-agent`:
every model alias the installed `vibe-acp` advertises becomes a selectable
OpenCode model (`vibe-agent/<alias>`, each thinking level a variant), backed by
ACP v1 over stdio, with one persistent Vibe session per OpenCode session and no
delegation prompt. That is the primary way to use this repository. The shared
facade (`src/vibe/`) is the ACP runtime it calls; the standalone binary
(`src/cli/`) is a diagnostic only, useful for checking a harness installation
without spending a token.

## What it is, and is not

`vibe-acp` is the only agent. It is spawned as a subprocess, owns the model
conversation, authentication and session storage, and speaks JSON-RPC 2.0
(newline-delimited) on stdio. Mistral documents and supports using this harness
from third-party IDE clients over ACP
(https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides); this project relies
only on that documented interface.

This project is a **pure ACP client**. It has

- no agent loop and no tool implementations of its own;
- no direct Mistral API calls (no `@mistralai/*`, no API host, no API key);
- no credential access (never reads `~/.vibe`, a keyring, `.env` or environment
  secrets, and never logs them);
- no network server and no shell string execution.

Distribution is Git source-checkout only. Both package manifests are `private`,
the provider depends on the root through `file:..`, and nothing is published to
npm. Do not run `npm install opencode-acp-client` or `npm install
opencode-vibe-provider`: those registry names are unrelated packages. See
[docs/distribution.md](docs/distribution.md).

## Requirements

- **Node.js >= 22.19.0** (verified with Node 22.24.0 and npm 10.8.2). One floor
  for both packages: the provider's OpenCode v2 host SDK
  (`@opencode/plugin` -> `@opencode/util` -> `@effect/platform-node` -> `undici`
  8) declares it.
- OpenCode **v2** with the V2 plugin API (`@opencode/plugin@^2.0.0`). The V1
  plugin API and any v3+ runtime are out of scope.
- The official Vibe CLI, installed and authenticated, providing `vibe-acp`
  (discovery checks `PATH` and the usual uv/pip install locations):
  `uv tool install mistral-vibe`, then `vibe --setup` (or `vibe-acp --setup`),
  following https://docs.mistral.ai/vibe/code/cli/install-setup
- A project directory you want the agent to work in.

If Vibe is not authenticated, the harness answers `-32000` and the client tells
you to run the official setup. This project never reads or manages Vibe
credentials.

## Install

From a checkout of this repository:

```sh
npm run setup     # root and provider: npm ci + npm run build each
```

`npm run setup` runs `npm ci` and `npm run build` at the root, then the same in
`opencode-vibe-provider/`. The two-package layout is intentional; there are no
npm workspaces. The committed `.npmrc` in the provider package makes a plain
provider install copy the built facade into its `node_modules` instead of
symlinking to the checkout, on npm 10 and 11 as well as npm 9. The copy contains
`dist/`, so build the root first and re-run the provider install after every
root rebuild.

On Windows and WSL the copy (or an absolute junction) is required: a symlink
created from WSL is a Linux symlink that Windows Node/Bun cannot follow, and the
plugin then fails to load. Re-run `npm ci` or replace the link with an absolute
junction; see [docs/troubleshooting.md](docs/troubleshooting.md), "Windows
notes".

Then register the plugin. Back up `~/.config/opencode/opencode.json`, add one
`plugins` entry next to any existing entries, pointing at the absolute path of
`opencode-vibe-provider/`, and restart OpenCode:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-vibe-provider",
      "options": { "concurrency": 2 }
    }
  ]
}
```

`vibe-agent/<alias>` models then appear in the model picker. If the harness is
missing or below the supported floor, the plugin publishes a placeholder model
(`vibe-agent/vibe-not-installed` or `vibe-agent/vibe-outdated`) that streams
the install or upgrade command instead of failing to load. No command in this
repository writes your OpenCode configuration.

Install and per-option detail: [opencode-vibe-provider/README.md](opencode-vibe-provider/README.md)
and [docs/vibe-provider.md](docs/vibe-provider.md).

## Verify

```sh
node dist/cli/main.js --check                 # spawn, handshake, shut down
cd opencode-vibe-provider && npm test         # provider unit, fake-agent and
                                              # real-server loading suites
```

`--check` never calls `session/new` and never sends `session/prompt`, so it is
never billable. Excerpt of the output on a working install:

```
opencode-acp-client --check
platform: linux
executable: /home/user/.local/bin/vibe-acp
discoverySource: known-location
protocolVersion: 1
agentInfo.name: @mistralai/mistral-vibe
agentInfo.version: 3.2.2
result: ok
```

Discovery at provider activation is also prompt-free: `initialize`,
`session/new`, a `session/set_config_option` switch per advertised model, and a
read-back of thinking choices.

## Configuration

The client owns a platform config directory outside `~/.vibe` (`config.json` and
a file-only, redacted `logs/app.log`):

- Linux: `$XDG_CONFIG_HOME/opencode-acp-client` (default
  `~/.config/opencode-acp-client`)
- macOS: `~/Library/Application Support/opencode-acp-client`
- Windows: `%APPDATA%\opencode-acp-client`

`OPENCODE_ACP_CLIENT_CONFIG_DIR` overrides the whole tree (absolute paths only,
never inside `~/.vibe`). Logs are never written to stdout; Vibe keeps its own
logs under `~/.vibe/logs`.

Provider options (`binary`, `args`, `minVersion`, `idleTimeoutMinutes`,
`concurrency`, `promptIdleTimeoutMs`, `elicitationUnseenGraceMs`) are summarized
in [opencode-vibe-provider/README.md](opencode-vibe-provider/README.md). The
security-sensitive settings (`containment`, `allowPayg`, `thinking`,
`thinkingByModel`, `hostTools`) are file-only, in `vibe-agent.json` under the
global OpenCode config directory, and are refused when passed as plugin
options. The host-tools bridge is **off by default**; list individual host tools
in `vibe-agent.json` to enable them for Vibe.

## Troubleshooting

Start with [docs/troubleshooting.md](docs/troubleshooting.md): harness discovery,
`initialize` failures, `-32000` auth, orphaned processes, prompt idle timeouts,
unanswered question forms, permission prompts, non-TTY use, Windows notes and log
locations. Common entries:

- `vibe-acp` not found -> install the official CLI, or pass
  `--vibe-acp <path>` / set `OPENCODE_ACP_CLIENT_VIBE_ACP`.
- Provider `vibe-agent` never appears on Windows or WSL -> the facade is a
  symlink; see the Windows note in the Install section.

## Platforms

| Platform | Status |
|---|---|
| Linux (CI, ubuntu-latest, Node 22.24.0) | full root and provider suites on every push: build, typecheck, lint, mandate audit, unit, fake-agent integration, packed smoke |
| Windows (CI, windows-latest, Node 22.24.0) | root process unit tests and provider unit tests |
| Windows native | manual QA recorded in `docs/qa/final-qa-report.md` (December 2026); not re-run by this pipeline |
| WSL | manual QA recorded in `docs/qa/final-qa-report.md` (December 2026); not re-run by this pipeline |
| macOS | not run; platform-parameterised unit tests cover path logic |

Windows process teardown uses `taskkill /T /F` instead of POSIX signals, and the
npm `.cmd` shim is needed for a global install; without one, invoke
`node dist/cli/main.js` explicitly.

## Security limits

- Subprocess lifecycle with a bounded shutdown ladder and process-group kill; no
  orphaned agents.
- Filesystem and terminal requests are confined to the project root
  (symlink-safe) with read/write byte caps when a consumer enables those
  handlers.
- Permissions default to ask; dangerous or session-wide grants are never
  auto-approved; timeouts deny. Provider permission requests arrive through
  OpenCode's own prompt.
- Credentials are never read, copied or logged; the child gets an allowlisted
  environment.
- No network server, no direct Mistral API, no shell string execution. Spawns
  use an argument array with `shell: false`.
- Vibe's own builtin tools are **not** sandboxed by this client or by the
  provider: in Vibe local mode they run inside the Vibe process, outside the ACP
  handlers. Never treat a provider session as a sandbox.
- Enforced by the dependency allowlist, ESLint rules and `npm run
  audit:mandate`.

Model and boundary: [SECURITY.md](SECURITY.md).

## CLI reference (diagnostic)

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

Exit codes: `0` success or diagnostic ok; `1` runtime or diagnostic failure
(`--check` reports a missing harness as `1`); `2` usage or configuration error;
`3` not installed (a missing `vibe-acp` surfaced through the facade, or missing
build output in the `bin/` launcher).

There is no interactive mode: invoking the binary without `--check` is a usage
error (exit `2`). Interactive Vibe sessions are the provider plugin's job.
`node bin/opencode-acp-client.js --check` works as an alternative entry, and
`npm link` / `npm i -g .` work after `npm run build` because the compiled entry
keeps its shebang.

## Development

```sh
npm run build && npm run typecheck && npm run lint && npm run unit && npm run integration
npm run audit:mandate
```

Every development step and regression test runs against the deterministic fake
agent in `tests/fake-agent/` (no network, no credentials, no model). The real
harness is used only for `--check` or an interactive session the user explicitly
authorized. Scripts, project layout and workflow:
[docs/development.md](docs/development.md); design and module contracts:
[docs/architecture.md](docs/architecture.md); protocol behavior:
[docs/acp-compatibility.md](docs/acp-compatibility.md). Scenarios and
environment variables for the fake agent:
[tests/fake-agent/README.md](tests/fake-agent/README.md).

## License

The root package, the shared facade and the CLI are MIT licensed; see
[LICENSE](LICENSE). Supplementary attribution is in [NOTICE](NOTICE). Parts of
the provider plugin are adapted from PVLPM/opencode-vibe-agent under MIT; the
provider ships its own [LICENSE](opencode-vibe-provider/LICENSE) and
[NOTICE](opencode-vibe-provider/NOTICE).

Release notes: [CHANGELOG.md](CHANGELOG.md). Development guidelines:
[CONTRIBUTING.md](CONTRIBUTING.md).
