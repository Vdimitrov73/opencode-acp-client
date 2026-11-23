# vibe-acp `--check` transcript

Evidence for T19/T20, captured 2026-11-23. Diagnostic only: `--check` performs
the ACP `initialize` handshake and shuts the harness down. It never creates a
session and never sends a model prompt.

## Environment

- Host: Linux (WSL2), Node 20.19.2, npm 9.2.0
- Client: opencode-acp-client 0.1.0, built with `npm run build`
- Harness: `vibe-acp` 3.1.2 at `/home/vlad/.local/bin/vibe-acp`
- Protocol: ACP v1

## Command

```sh
node dist/cli/main.js --check
```

Output (verbatim):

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

Exit code: 0.

Observations:

- The harness answers protocol version 1 and advertises `loadSession`, session
  list/close/fork and image + embedded-context prompts (no audio).
- Our client advertises exactly `fs.readTextFile`, `fs.writeTextFile` and
  `terminal: true`. `elicitation.form` and `plan` are not advertised.
- One auth method (`browser-auth`) is reported. `--check` does not
  authenticate, does not read credentials and does not call `session/new`.
- Shutdown completed and the child process exited.

## Not-installed branch

```sh
node dist/cli/main.js --check --vibe-acp /nonexistent/vibe-acp
```

Output (verbatim):

```
opencode-acp-client --check
platform: linux
project: /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client
vibe-acp not found (configured path: /nonexistent/vibe-acp) on linux.
searched: /nonexistent
Install the official Mistral Vibe CLI:
  uv tool install mistral-vibe
  see https://docs.mistral.ai/vibe/code/cli/install-setup
Alternatively pass --vibe-acp <path> (or set OPENCODE_ACP_CLIENT_VIBE_ACP).
```

Exit code: 1. No crash, no stack trace, no hung child.

## Fake-agent check

```sh
node dist/cli/main.js --check --vibe-acp tests/fake-agent/fake-agent.mjs
```

```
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

Exit code: 0.

## Gaps

- No live interactive session with a model prompt was run. That needs explicit
  user authorization and is billable; it is out of scope for this plan.
- The real harness version observed (3.1.2) differs from the pinned research
  snapshot (3.1.4). All protocol claims in `docs/acp-compatibility.md` remain
  gated on advertised capabilities, not on this version string.
- The agent stderr/log files under `~/.vibe/logs` were not inspected for this
  run; the client's own log is at the platform config directory
  (`logs/app.log`) and is redacted.
