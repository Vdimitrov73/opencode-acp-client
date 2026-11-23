# vibe-acp `--check` evidence (T19)

Task T19, plan 20261123-opencode-acp-client. Captured 2026-11-23 on the build
machine. Diagnostic only: `--check` discovers the harness, performs the ACP
`initialize` handshake, prints the negotiated protocol version / agent info /
capabilities, then shuts the harness down. It never calls `session/new`, never
sends `session/prompt`, never calls `authenticate`, and never reads credential
material. A live prompt run is out of scope for this task (it needs explicit
user authorization and is billable).

## 1. Environment and probe

At research time (T01, `docs/research/vibe-harness.md` section 12) `vibe-acp`
was not installed. On 2026-11-23 the harness is present, but only in the
uv-tool user directory, which is NOT on this shell's `PATH`:

```
$ echo "$PATH"
/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/usr/lib/wsl/lib
```

Verbatim probe (commands run from the repository root):

```
$ which vibe-acp vibe
[exit 1]
$ vibe-acp --version
/bin/bash: line 6: vibe-acp: command not found
[exit 127]
$ vibe --version
/bin/bash: line 8: vibe: command not found
[exit 127]
$ ls ~/.local/bin
apm
env
env.fish
python3.14
uv
uvx
vibe
vibe-acp
vibe-app-server
[exit 0]
$ command -v uv
[exit 1]
```

The `ls ~/.local/bin` entries relevant to the harness are symlinks into the uv
tool environment:

```
vibe -> /home/vlad/.local/share/uv/tools/mistral-vibe/bin/vibe
vibe-acp -> /home/vlad/.local/share/uv/tools/mistral-vibe/bin/vibe-acp
vibe-app-server -> /home/vlad/.local/share/uv/tools/mistral-vibe/bin/vibe-app-server
```

Absolute-path invocation (bypassing `PATH`):

```
$ ~/.local/bin/uv --version
uv 0.11.26 (x86_64-unknown-linux-gnu)
$ ~/.local/bin/vibe --version
vibe 3.1.2
$ ~/.local/bin/vibe-acp --version
vibe-acp 3.1.2
```

`~/.local/share/uv/tools/mistral-vibe/uv-receipt.toml` confirms the package
name and entrypoints (metadata only; no config or credential file was read):

```
[tool]
requirements = [{ name = "mistral-vibe" }]
python = "cpython-3.14+gil-any-any-any"
entrypoints = [
    { name = "vibe", install-path = "/home/vlad/.local/bin/vibe", from = "mistral-vibe" },
    { name = "vibe-acp", install-path = "/home/vlad/.local/bin/vibe-acp", from = "mistral-vibe" },
    { name = "vibe-app-server", install-path = "/home/vlad/.local/bin/vibe-app-server", from = "mistral-vibe" },
]
```

Client build: `npm run build` (TypeScript, `dist/`), Node 20.19.2, npm 9.2.0.
Harness: `vibe-acp` 3.1.2. Protocol: ACP v1.

Because `~/.local/bin` is not on `PATH`, discovery succeeds through the
known-install-location fallback (`src/process/discovery.ts`, HOME + `/.local/bin`),
reported as `discoverySource: known-location`.

## 2. Real `vibe-acp` handshake

Command:

```sh
node dist/cli/main.js --check
```

Exit code: 0. stdout (verbatim), stderr empty:

```
opencode-acp-client --check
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

### 2.1 Comparison with `docs/research/vibe-harness.md`

| Expectation (research section 6) | Observed with 3.1.2 | Verdict |
|---|---|---|
| `protocolVersion` 1 echoed | `protocolVersion: 1` | match |
| `agentCapabilities.loadSession = true` | `"loadSession":true` | match |
| `sessionCapabilities {close, list, fork}` | `{"list":{},"fork":{},"close":{}}` | match |
| `authMethods` present | `browser-auth` (only; no `_meta` opt-ins advertised) | match |
| `promptCapabilities {image:true, embeddedContext:true, audio:false}` | `{"image":true,"audio":false,"embeddedContext":true}` | match |
| `agentInfo.name` `@mistralai/mistral-vibe`, title/version | name/title/version as above (3.1.2) | match |
| stdout is JSON-RPC-only; diagnostics on stderr | no stray stdout text; stderr empty | match |

The negotiated protocol version is exactly the version the client pins
(`acp.PROTOCOL_VERSION = 1`), so the client's version check did not fire.
No protocol-level incompatibility was observed, therefore no change to
`src/acp/**` was needed for this task.

### 2.2 What the client advertised

`clientCapabilities: {"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}`

- No `elicitation.form`, so `vibe-acp` disables its interactive user-input
  tools for a session (documented behavior in `docs/research/vibe-harness.md`
  section 15 item 6). Intentional: this client has no form renderer yet.
- No `_meta` auth opt-ins, so only `browser-auth` is listed. `--check` reports
  the method and stops; it never calls `authenticate` and never handles a
  credential.
- `session.fork` is advertised by the agent but not reported as supported,
  because the client does not implement forking; `supportedFeatures` is derived
  from what the client consumes, not from everything the agent offers.

### 2.3 No-prompt proof

- By construction, `runCheck` (`src/cli/check.ts`) spawns the agent, calls
  `AcpClient.start()`, prints the ledger and shuts down. `start()` sends exactly
  one request, `initialize` (`src/acp/client.ts` `runStart`); there is no
  `session/new`, no `session/prompt`, no `authenticate` call on this path.
- The fake-agent request-log test
  (`tests/integration/cli.test.ts`, "--check diagnostic > completes initialize
  only ...") asserts `initialize` is present and `session/new`,
  `session/prompt` and `authenticate` are absent from the agent log, and that
  the child process is gone afterwards.
- No `mistral-vibe` / `vibe.acp` process remained after the real runs above.

### 2.4 Auth behavior at initialize

`vibe-acp` 3.1.2 does not require authentication at `initialize`; it answers
normally and lists `browser-auth`. Nothing was authenticated during this
diagnostic. An unauthenticated session would surface later as a `-32000`
"Missing API key" error on `session/new` or `session/prompt`, which is handled
by the session layer (never by `--check`).

## 3. Not-installed branch

Because the harness is installed on this machine, the absent path is verified
hermetically: `env -i` with a temporary `HOME` (so the known-location fallback
finds nothing) and a minimal `PATH`.

Command:

```sh
env -i HOME=/tmp/opencode/t19/emptyhome PATH=/usr/bin:/bin \
  node dist/cli/main.js --check
```

Exit code: 1. stdout (verbatim), stderr empty:

```
opencode-acp-client --check
platform: linux
project: /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client
vibe-acp not found on linux.
searched: /usr/bin, /bin, /tmp/opencode/t19/emptyhome/.local/bin, /usr/local/bin, /opt/homebrew/bin
Install the official Mistral Vibe CLI:
  uv tool install mistral-vibe
  see https://docs.mistral.ai/vibe/code/cli/install-setup
Alternatively pass --vibe-acp <path> (or set OPENCODE_ACP_CLIENT_VIBE_ACP).
```

Checked: non-zero exit, clear official-install instruction naming
`uv tool install mistral-vibe` and `https://docs.mistral.ai/...`, the probed
directories, no stack trace, no crash, no hung child. The output contains no
environment dump and no credential material (grep for API key/token/secret
patterns over the captures matched only the executable path, the agent package
name and its title).

A configured-but-missing path takes the same branch with a
`vibe-acp not found (configured path: ...)` line and exit code 1 (asserted by
`tests/integration/cli.test.ts`, "exits 1 with install instructions when
vibe-acp is absent").

## 4. Fake-agent contrast run

Command (the CLI needs an interpreter to run the `.mjs` fake agent):

```sh
node dist/cli/main.js --check --vibe-acp "$(command -v node)" -- \
  "$PWD/tests/fake-agent/fake-agent.mjs" --scenario log-requests
```

Exit code: 0. stdout (verbatim), stderr empty:

```
opencode-acp-client --check
platform: linux
project: /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client
executable: /usr/bin/node
discoverySource: config
protocolVersion: 1
agentInfo.name: fake-vibe
agentInfo.version: 0.0.0-test
agentInfo.title: Fake Vibe (test)
agentCapabilities: {"loadSession":true,"promptCapabilities":{"image":true,"embeddedContext":true,"audio":false},"sessionCapabilities":{"list":{},"close":{},"fork":{}}}
clientCapabilities: {"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}
supportedFeatures: prompt.embeddedContext, prompt.image, session.close, session.list, session.load
authMethods: browser-auth (reported only; --check does not authenticate)
result: ok
```

The fake agent mirrors the real capability shape, so the report lines differ
only in `executable`/`discoverySource` and the `agentInfo` values. This
confirms the deterministic gate stays equivalent to the real harness for the
initialize-only flow.

## 5. Verdict

- The real `vibe-acp` 3.1.2 handshake succeeds: `--check` exits 0, prints
  protocol version 1, `loadSession: true`, `sessionCapabilities {list, fork,
  close}`, prompt capabilities `{image, embeddedContext, audio:false}` and one
  auth method, then shuts down cleanly with no orphan process.
- No compatibility fix in `src/acp/**` was required; nothing in the negotiated
  initialize exchange conflicts with the client's expectations.
- The not-installed branch is verified as a separate, clean exit-1 path with
  official install instructions and no crash, env dump or credential material.
- Observations / gaps (not fixed here, outside this task's code scope):
  - `src/process/discovery.ts` `INSTALL_INSTRUCTION` still says
    `uv tool install vibe`; the real package is `mistral-vibe` (confirmed by
    `uv-receipt.toml` and `docs/research/vibe-harness.md`). The `--check`
    message uses the correct hint from `src/cli/check.ts`, so the user-visible
    diagnostic is accurate; the `NotInstalledError` text used by the TUI start
    path should be aligned in a follow-up.
  - Harness version observed is 3.1.2, which is below the 3.1.4 research
    snapshot, but every claim used by the client is capability-gated, not
    version-gated.
  - Live interactive session with a real model prompt: OUT OF SCOPE, not run.
  - `~/.vibe/logs` was not inspected; the client's own log is written to its
    isolated platform config directory and is redacted.

## 6. Reproduce

```sh
npm run build
node dist/cli/main.js --check
env -i HOME=/tmp/opencode/t19/emptyhome PATH=/usr/bin:/bin node dist/cli/main.js --check
node dist/cli/main.js --check --vibe-acp "$(command -v node)" -- \
  "$PWD/tests/fake-agent/fake-agent.mjs" --scenario log-requests
npm run unit && npm run integration
```
