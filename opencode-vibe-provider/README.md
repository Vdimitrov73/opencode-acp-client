# opencode-vibe-provider (`vibe-agent`)

OpenCode v2 provider plugin that registers every model the official Mistral
Vibe harness (`vibe-acp`) advertises as a native OpenCode model
(`vibe-agent/<alias>`, thinking levels as `#variants`), backed by ACP v1
over stdio through the shared `opencode-acp-client` facade. Full behavior,
discovery, limits, and internals: [`docs/vibe-provider.md`](../docs/vibe-provider.md).

## Requirements

- Node.js >= 20.
- OpenCode **v2** with the V2 plugin API (`@opencode/plugin@^2.0.0`). The V1
  API and any v3+ runtime are out of scope.
- The official Vibe CLI, installed and authenticated, providing `vibe-acp`
  (`uv tool install mistral-vibe`, then `vibe --setup`). This plugin never
  reads or manages Vibe credentials.

## Install (from a checkout)

```sh
# 1. Root facade (the provider depends on it via file:..)
npm ci && npm run build

# 2. Provider package
cd opencode-vibe-provider
npm ci && npm run build && npm test
```

Then register it in your OpenCode config (`~/.config/opencode/opencode.json`;
back up the file first and keep any existing `plugins` entries):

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

Restart OpenCode. `vibe-agent/<alias>` models appear in the model picker.
If the harness is missing or too old, the plugin publishes a placeholder
model that streams the install/upgrade command instead of failing to load.

> **Windows + WSL caveat:** installing this package from WSL creates a Linux
> LX_SYMLINK (`node_modules/opencode-acp-client -> ../..`) that Windows
> Node/Bun cannot follow, so the plugin fails to load. Replace it with an
> absolute junction (or install with `--install-links=false`). Details:
> [`docs/troubleshooting.md`](../docs/troubleshooting.md), "Windows notes".

## Options (summary)

Plugin options: `binary`, `args`, `minVersion`, `idleTimeoutMinutes`,
`concurrency`, `promptIdleTimeoutMs` (silence window for a streaming prompt,
default 300 s), `elicitationUnseenGraceMs` (unanswered-question grace,
default 120 s). The file-only settings in `vibe-agent.json` (global OpenCode
config directory) win over plugin options for shared keys and include the
security-sensitive ones — `containment`, `allowPayg`, `thinking`,
`thinkingByModel`, and `hostTools` — which are refused when passed as plugin
options. **`hostTools` is disabled by default**; enable individual host
tools for Vibe only by listing them in `vibe-agent.json`. See
[`docs/vibe-provider.md`](../docs/vibe-provider.md) for the full table.

## Security in one paragraph

Vibe's own builtin tools run inside the `vibe-acp` process and are **not
sandboxed** by this plugin (finding F2, [`SECURITY.md`](../SECURITY.md));
approvals surface through OpenCode's permission prompt and are capped at
one-time grants. No agent loop, no direct Mistral API, no credential access,
no network server (sole exception: the off-by-default host-tools bridge's
local IPC socket under the temp directory, no TCP).

## Verify

```sh
cd opencode-vibe-provider && npm test   # unit + fake-agent integration +
                                        # real-server loading (skips without
                                        # an opencode binary)
node ../dist/cli/main.js --check        # root diagnostic against real vibe-acp
```

## License

MIT License (see `../LICENSE`). Parts of this package are adapted from
PVLPM/opencode-vibe-agent under MIT; see [`NOTICE`](NOTICE).
