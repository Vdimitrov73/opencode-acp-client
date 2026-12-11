# OpenCode provider: vibe models as native OpenCode models

`opencode-vibe-provider/` is a second OpenCode v2 plugin package in this
repository. Where the delegate plugin (docs/opencode-plugin.md) exposes Vibe
as one tool an orchestrating model must be asked to call, this package
registers Mistral Vibe as an ordinary OpenCode provider, `vibe-agent`: every
model alias the installed `vibe-acp` advertises becomes a selectable OpenCode
model (`vibe-agent/<alias>`), each advertised thinking level a variant
(`vibe-agent/<alias>#high`). Picking a Vibe model in the model menu, in an
agent definition, or with `opencode run --model vibe-agent/<alias>` is all
the interaction needed; no delegation prompt is involved.

The mechanism follows the public reference package
`opencode-vibe-agent` (PVLPM): discovery from a throwaway vibe-acp session,
models published through the provider editor, and an AI SDK `LanguageModelV3`
backed by the ACP runtime. This implementation is deliberately narrower: no
persistent per-session child, no host-tools bridge, no title/compaction
hooks. Each model call spawns one ephemeral `vibe-acp` through the shared
facade (`opencode-acp-client/vibe`), opens a session, selects the model (and
variant) with `session/set_config_option`, sends the flattened OpenCode
conversation as one task, and streams the reply text back. Vibe keeps its own
agent loop and tools; OpenCode keeps sessions, permissions UI and accounting.

## Install (executed by the user)

Build both packages, back up `~/.config/opencode/opencode.json`, add a
`plugins` entry next to any existing entries, verify headlessly, restart:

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

Options (all optional):

| Option | Meaning |
|---|---|
| `binary` | Absolute path to the `vibe-acp` executable (must exist; otherwise ignored and the facade discovery chain is used). |
| `args` | Extra argv for `vibe-acp` (list of strings). |
| `minVersion` | Runtime floor for the outdated placeholder (default `3.2.0`); `null` disables the check. |
| `concurrency` | Parallel model calls (one subprocess each); default 2, invalid values fall back to 2. |

## Discovery

At activation the plugin runs discovery once, in a throwaway session in the
server process's working directory: `initialize`, `session/new`, then for
each advertised `model` choice a `session/set_config_option` switch and a
read-back of the advertised `thinking` choices. No prompt is ever sent, so
discovery is never billable. Results are not cached across restarts (restart
OpenCode to re-discover after upgrading Vibe or changing its configuration).

ACP publishes no context lengths and advertises most models under both
their canonical name and their alias. Discovery therefore also reads Vibe's
model metadata — the model catalogue cache (`max_context_length`, vision,
aliases) and the `[[models]]` name/alias/context/image fields from the
managed-config cache and local `config.toml` (model fields only; nothing
else in those files is read or logged). Alias/name pairs collapse to one
published model (preferring the alias), and the context limit and image
capability come from that metadata, falling back to OpenCode defaults.

Failure degrades instead of failing activation: a missing/unstartable
runtime publishes one placeholder model, `vibe-agent/vibe-not-installed`,
and a runtime below the floor publishes `vibe-agent/vibe-outdated`. Selecting
either streams the install/upgrade command as the reply and spawns nothing.

## What a call does

1. The `model.request` hook stamps the OpenCode session's directory on the
   request headers; the language model runs the call there (falling back to
   the server cwd when the session lookup fails).
2. The conversation is flattened to one task text (system block first, then
   user/assistant/tool transcript; reasoning parts are not forwarded, file
   parts degrade to `[attachment: <media type>]` labels).
3. One ephemeral facade agent: session, `setModel`, optional
   `setConfigOption("thinking", <variant>)`, one prompt turn. Thought chunks
   are dropped; text chunks stream as `text-delta` parts; usage and the stop
   reason map to the AI SDK finish/usage shapes.
4. Vibe permission requests are relayed through the same bridge rules as the
   delegate plugin: mapped kinds (`read`, `edit` family, `execute`) assert
   through OpenCode with `save: []` and one-time-only answers; anything else
   is denied without asking.

## Limitations (vs. the reference provider)

- **No session persistence:** each call is a fresh Vibe session with the
  conversation re-sent as text. Vibe-side history, compaction and caching do
  not carry over; multi-turn coherence is whatever the transcript plus
  Vibe's own context files give it.
- **No host-tools bridge:** OpenCode's own tools (including `subagent`,
  plugin tools and MCP tools served by OpenCode) are not callable by the
  Vibe model; it uses Vibe's native tools only.
- **No image input:** models publish text input only (plus image when the
  runtime advertises image prompt capability, in which case attachments
  still degrade to labels because the facade prompt is text-only).
- **Compaction is host-side and deterministic.** OpenCode's `compaction`
  hook is answered from the request itself (objective + carried previous
  summary + latest asks; adapted from PVLPM/opencode-vibe-agent, see the
  package NOTICE) with no model call and nothing stored. Title requests
  still run as ordinary prompts. The flattened-task cap scales with each
  model's published context (≈3 chars/token, hard-capped), so formal
  OpenCode compaction — not silent truncation — bounds long sessions.
- Cold start per call: every model call pays one `vibe-acp` spawn and
  handshake before its first token.

## Trust boundary

The plugin adds no credential handling: it never reads Vibe credentials
(the facade's discovery and child-env allowlist apply). The one exception
to "never reads the Vibe home" is model metadata: the catalogue cache and
the `[[models]]` fields of the managed-config cache/local `config.toml` are
read for context limits, vision flags and name/alias pairs only — no other
keys are parsed and nothing from those files is logged. It spawns with an
argument array and `shell: false`, bounds concurrency, and reaps every
child on unload or call failure. The runtime is `>= 3.2.0` by default
because model/thinking selection over `session/set_config_option` and the
discovery shape were verified against the 3.2.x line; the placeholder model
is the degradation path for anything older. Security properties of the ACP
core itself are in [../SECURITY.md](../SECURITY.md) and
[plugin-security.md](plugin-security.md).

## Verification

```sh
cd opencode-vibe-provider
npm ci --install-links=false
npm run build
npm run typecheck
npm test   # unit, fake-agent provider integration, real-server loading
```

The loading suite boots the installed OpenCode binary against the fake agent
(`--scenario model`) and proves provider `vibe-agent` plus both fake models
are published. No test sends a prompt to the real harness.
