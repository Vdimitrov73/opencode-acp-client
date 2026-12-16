# opencode-vibe-provider (`vibe-agent`)

OpenCode v2 provider plugin that registers every model the official Mistral
Vibe harness (`vibe-acp`) advertises as a native OpenCode model
(`vibe-agent/<alias>`, thinking levels as `#variants`), backed by ACP v1
over stdio through the shared `opencode-acp-client` facade. Full behavior,
discovery, limits, and internals: [`docs/vibe-provider.md`](../docs/vibe-provider.md).

## Requirements

- Node.js >= 22.19.0 (verified with Node 22.24.0). The provider's OpenCode v2
  host SDK (`@opencode/plugin` -> `@opencode/util` -> `@effect/platform-node`
  -> `undici` 8) declares this floor, so Node 20 is not supported for the
  provider. The root facade and CLI still support Node >= 20.
- OpenCode **v2** with the V2 plugin API (`@opencode/plugin@^2.0.0`). The V1
  API and any v3+ runtime are out of scope.
- The official Vibe CLI, installed and authenticated, providing `vibe-acp`
  (`uv tool install mistral-vibe`, then `vibe --setup`). This plugin never
  reads or manages Vibe credentials.

## Install (from a checkout)

This package is distributed only from this Git checkout and is marked
`private`. Do not install `opencode-vibe-provider` from npm; its packed
tarball is not independently installable because it depends on
`opencode-acp-client` through `file:..`.

```sh
# 1. Root facade (the provider depends on it via file:..)
npm ci && npm run build

# 2. Provider package
cd opencode-vibe-provider
npm ci --install-links=true && npm run build && npm test
```

`--install-links=true` makes npm copy the `file:..` facade into the provider's
`node_modules` instead of linking to the checkout. npm 9 defaults to a copy;
npm 10 and 11 default to a symlink. Use the explicit flag for the same result
on every npm version. The copy includes the built `dist/` directory, so build
the root first, and re-run the provider install after every root rebuild.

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

> **Windows + WSL caveat:** npm 10 and 11 default to a symlink for `file:..`
> dependencies. A symlink created from WSL is a Linux LX_SYMLINK that Windows
> Node/Bun cannot follow, so the plugin fails to load. Install with
> `npm ci --install-links=true` to create a real package copy, or replace an
> existing symlink with an absolute junction. Details:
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

The provider tests need Node.js >= 22.19.0; the root diagnostic needs
Node.js >= 20.

## License

MIT License (see [`LICENSE`](LICENSE)). Parts of this package are adapted from
PVLPM/opencode-vibe-agent under MIT; see [`NOTICE`](NOTICE).
