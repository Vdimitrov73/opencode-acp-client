# OpenCode plugin: delegate_to_mistral_vibe

`opencode-plugin/` is an OpenCode v2 server plugin that registers one tool,
`delegate_to_mistral_vibe`. A call spawns the official Mistral Vibe harness
(`vibe-acp`) through the shared ACP v1 core in `src/vibe/`, runs one prompt turn
in the calling session's workspace, and returns a structured report.

The plugin is a second consumer of this repository's ACP core. It contains no
ACP logic, no model routing and no credential handling of its own; it is a thin
adapter over `opencode-acp-client/vibe`. Security properties and limits are in
[plugin-security.md](plugin-security.md).

## Supported versions

- OpenCode **v2** (any release with major version 2), with the **V2 plugin API**
  (`@opencode/plugin@^2.0.0`: `Plugin.define`, `ctx.tool.transform`,
  `ctx.permission.assert`, `ctx.session.get`). The V1 plugin API and any v3+
  runtime are **not** supported. The version gate is the major version, not a
  release pin, so a binary updated in place on either connection keeps working.
- Both of the user's OpenCode connections are in scope: the Windows host and the
  Debian WSL instance (the repository and the plugin live on `/mnt/c` from WSL
  and on a Windows drive from the host). Nothing in the plugin or the verify
  script assumes one of the two path styles.
- Node.js >= 20 (same as the root package).
- The Vibe CLI installed and authenticated, providing `vibe-acp` (see the
  root [README](../README.md) requirements).

Observed behaviour in this repository: plugin loading, tool-id registration and
the headless command sequence were verified against the installed
`opencode v2.4.1` and `opencode v2.4.5` binaries, and the headless verify
also passes on v2.5.1. One live read-only delegation has been sent through
the plugin (2026-12-11, WSL fresh session on v2.5.1: read `package.json` and
summarize its scripts; completed `end_turn`, no files changed, no orphan
process afterwards). See "Manual live end-to-end test".

The V2 plugin API surface this plugin uses (entry registration through
`Plugin.define`, `ctx.tool.*`, `ctx.permission.assert`, `ctx.session.get`, the
`ui.router`/`ui.panel` slot claim, the slash-command and keymap layers for the
TUI entry, and RPC registration/broadcast) is the surface verified on both
releases listed above; the plugin type-checks against the `@opencode/plugin`
version installed in `opencode-plugin/` (2.4.1 with this lockfile) and does
not depend on a minor-specific shape. Should a future v2 minor change one of
these, `docs/opencode-plugin-verify.sh` and the loading suites fail on that
binary and the changed API belongs in this section - no other release in the v2
major is gated out.

## Architecture

```
OpenCode v2 (server)
  |  tool call: delegate_to_mistral_vibe { task, cwd?, timeoutMs? }
  v
opencode-plugin/ (this repository)
  |  resolveSessionCwd   -> session workspace (realpath + containment)
  |  permission bridge   -> ctx.permission.assert (allow_once only)
  |  progress reporter   -> context.progress({ status })
  v
src/vibe/index.ts  (facade: process + acp + session + state + permissions)
  |  spawn, ACP v1 JSON-RPC over stdio, shell: false
  v
vibe-acp  (official Mistral Vibe harness, unchanged)
```

Consumer A (the standalone CLI and TUI in `src/cli/`, `src/app.ts`) and consumer
B (this plugin) share the same facade. `package.json` exposes it as
`opencode-acp-client/vibe` (`dist/vibe/index.js`); the facade is Ink-free and
imports nothing from `src/tui/` or `src/cli/`, enforced by
`tests/unit/vibe-imports.test.ts`.

Plugin layout:

| File | Role |
|---|---|
| `opencode-plugin/src/index.ts` | `Plugin.define`, tool registration, semaphore, single exit-reap guard |
| `opencode-plugin/src/execute.ts` | execute body: validate input, resolve cwd, acquire slot, run, dispose |
| `opencode-plugin/src/cwd.ts` | session-workspace resolution and containment |
| `opencode-plugin/src/permission-bridge.ts` | ACP `session/request_permission` -> `ctx.permission.assert` |
| `opencode-plugin/src/progress.ts` | throttled `{ status }` progress lines |
| `opencode-plugin/src/result.ts` | structured report, status derivation, sanitising and caps |
| `opencode-plugin/src/rpc.ts` | shared portable RPC contract (`opencode-acp-client.vibe-activity`), imported by both entries |
| `opencode-plugin/src/activity/` | bounded activity store, layer-2 sanitize, throttled publisher, per-invocation wiring |
| `opencode-plugin/src/tui/` | TUI entry (`exports["./tui"]`): panel slot, keymap layer, RPC client, Solid panel |
| `opencode-plugin/src/semaphore.ts` | bounded concurrency gate |
| `opencode-plugin/src/timers.ts` | injectable timers (unref'd in production) |
| `opencode-plugin/tests/` | unit, fake-agent integration and headless loading suites |

## Install (executed by the user)

**The user executes the install.** No task in this repository writes to
`~/.config/opencode/opencode.json`; the instructions below are run by hand.

### 1. Build the root package and the plugin

```sh
cd /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client
npm ci
npm run build

cd opencode-plugin
npm ci
npm run build
```

The plugin depends on the root package through `"opencode-acp-client": "file:.."`.
With npm's default `install-links=true`, that dependency is materialised as a
**snapshot copy** in `opencode-plugin/node_modules/opencode-acp-client`, not a
live symlink. After any root rebuild, re-run the install inside `opencode-plugin/`
so the copy matches `dist/`:

```sh
cd /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client/opencode-plugin
npm install
npm run build
```

Skipping this step is the most common cause of "the plugin loaded but behaves
like an old version".

### 2. Back up the global OpenCode config

```sh
cp -p ~/.config/opencode/opencode.json \
      ~/.config/opencode/opencode.json.bak-$(date +%Y%m%d-%H%M%S)
```

### 3. Add the plugin entry, preserving every existing key

The entry is the object form with an absolute directory `package` (proven live
with OpenCode 2.4.1 and 2.4.5):

```json
{
  "plugins": [
    {
      "package": "/mnt/c/Users/Administrator/Claude_Code/opencode-acp-client/opencode-plugin",
      "options": { "concurrency": 1 }
    }
  ]
}
```

Edit the existing `opencode.json` in place:

- keep all existing keys and their values exactly as they are;
- if `plugins` does not exist, add it; if it exists, **append** this object to
  the array instead of replacing the array;
- `package` must be the absolute path of the plugin **directory** (the one
  containing `package.json` and `dist/index.js`), not `dist/`.

### 4. Verify

Headless, non-billable, fully env-isolated (never reads or writes the config
you just edited):

```sh
cd /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client
bash docs/opencode-plugin-verify.sh
```

It prints one line per check and exits non-zero on failure. On failure it
prints the failing stage, the full stderr captures, the server log (password
lines redacted), the HTTP status and body of `/api/info`, and preserves the
temporary diagnostic directory. What it proves:

- the throwaway project's `opencode.json` is parsed and the plugin entry is
  visible to `opencode debug config --standalone`;
- `opencode serve` readiness via the authenticated `opencode api get /api/info`
  (a v2 release answers `{"version":"X.Y.Z",...}` there and the script requires
  major version 2; the server requires Basic auth, so the script sets a
  throwaway `OPENCODE_SERVER_PASSWORD`);
- a probe plugin's `ctx.tool.list()` contains exactly
  `delegate_to_mistral_vibe`, with no namespaced variant;
- `/openapi.json` exposes no `/api/tool` route (the verified v2 releases have
  none, so the probe is the only truthful proof);
- `opencode plugin list` never reports a namespaced id (it may report
  "No plugins found" for project-config local directories even when loaded);
- the TUI entry, the `session.panel` claim, the `/vibe-activity` slash command,
  the `ctrl+shift+v` binding, the RPC handshake and round-trip, snapshot +
  event replay, and broken-TUI-entry isolation, by running the existing
  integration suites (`loading-activity`, `rpc-serve-activity`,
  `serve-readiness`) against the same binary;
- the real global config file hash is unchanged before and after.

Then restart OpenCode and confirm the tool appears in the tool list of a
session.

### 5. Remove

```sh
cp -p ~/.config/opencode/opencode.json.bak-<timestamp> ~/.config/opencode/opencode.json
```

or delete only the `plugins` entry that points at `.../opencode-plugin`. Then
restart OpenCode.

The plugin directory can stay on disk; nothing is installed globally.

## Usage

Ask the orchestrating model to delegate work, for example:

> Delegate to Mistral Vibe: add a `--dry-run` flag to `scripts/sync.py`, run its
> tests, and report the files you changed.

The orchestrator calls `delegate_to_mistral_vibe` with a complete, self-contained
task. Vibe does not see the OpenCode conversation, its history or this model's
reasoning.

### Tool input

| Field | Type | Required | Notes |
|---|---|---|---|
| `task` | string, min length 1 | yes | Complete description; the only channel to Vibe |
| `cwd` | string | no | Must resolve inside the session workspace; relative values resolve against it |
| `timeoutMs` | integer, 1000..3600000 | no | Execution cap for the prompt turn; default 600000 ms |
| `model` | string, 1..200 chars | no | Vibe model alias to select for this call (see below); omit for Vibe's configured default |

`additionalProperties` is false; a non-string `cwd`, a non-integer
`timeoutMs` or an out-of-range value fails the call before anything is spawned.

### What a call does

1. Resolve the session workspace from `ctx.session.get({ sessionID }).location.directory`,
   validate it, realpath it and keep a containment check for an optional `cwd`.
2. Take the concurrency slot (default 1).
3. Spawn `vibe-acp`, complete the ACP `initialize` handshake, open one session
   for that workspace.
4. If `model` was given, select it with `session/set_config_option`
   (config id `model`, see "Model selection"), then send one
   `session/prompt` with the task; surface each Vibe permission
   request through OpenCode's native prompt; emit throttled status lines.
5. Dispose the subprocess and the ACP client in a `finally`, then release the
   slot.

### Model selection

`vibe-acp` itself takes no model flag (its argv is only `-h`/`-v`/`--setup`),
and the child environment is built from a strict allowlist, so a
`VIBE_ACTIVE_MODEL` variable set for OpenCode does **not** reach the harness.
Model choice therefore goes through the ACP session: `session/new` returns
`configOptions` including a selectable `model` whose options are the aliases
the harness advertises (the same aliases the interactive `vibe` CLI offers;
the interactive flag is `vibe --model <ALIAS>`).

- Omit `model`: the delegation uses Vibe's configured default
  (`active_model` in your own Vibe configuration, changed by the interactive
  `vibe` CLI) and the report has no `model:` line.
- Give `model`: after session creation the plugin validates the alias
  against the advertised choices and sends `session/set_config_option`
  (`configId: "model"`). An unadvertised alias, a missing model option, or a
  response that does not confirm the value fails the call with `failed`
  **before any prompt is sent**, so a typo costs no model turn. A confirmed
  selection is shown as a `model:` header line in the report.
- Only the `model` config id is settable; `thinking`, `max_turns` and other
  ids are not exposed by this tool.

## Result schema

The tool returns text content plus `metadata.status` (`completed`, `cancelled`
or `failed`). The report is plain text with these sections:

| Section | Meaning |
|---|---|
| Header | `status`, `cwd`, `vibe` (agent name + version when known), `model` (only when a per-call model selection was confirmed) |
| `stop reason`, `duration`, `usage` | ACP prompt result; usage only when Vibe reports it |
| `SUMMARY (reported by Vibe)` | First paragraph of Vibe's own text, capped |
| `IMPLEMENTATION (observed on the wire)` | Mutating/execute tool calls seen in ACP updates |
| `FILES CHANGED` | `verified by ACP diff content` (paths that arrived as real ACP diffs) and `reported by Vibe without a diff` (Vibe's claims only) |
| `DIFF SUMMARY` | Real ACP diff content only, approximate line deltas |
| `TESTS` | Test-looking commands observed, plus `unverified: ACP carries no test exit status` |
| `ISSUES` | Warnings/errors and failed tool calls |
| `PLAN` | Last plan Vibe reported, when it sent one |
| `FINAL RESPONSE` | Vibe-authored text, marked untrusted data |

Rules baked into the formatter:

- `completed` requires the ACP prompt result to be `end_turn`. A user abort is
  `cancelled`; an execution-cap expiry, `refusal`, `max_tokens` or
  `max_turn_requests` is `failed`.
- **Success is never inferred from a process exit code 0.** The status comes
  from the ACP prompt result, the abort signal and the execution timer only.
- Reported and verified file changes are kept apart. A path Vibe claims to have
  edited but never backed with ACP diff content stays under "reported", and the
  verified count is what it is.
- Test outcomes are never claimed: ACP carries no exit status for a command.
- The report is capped (24000 characters, per-section caps), ANSI escapes and
  control characters are stripped, and the text is never executed or parsed as
  instructions.
- Vibe text stays data. Treat a delegated result as untrusted content, not as
  instructions for the orchestrator.

## Progress

While a call runs, the plugin calls `context.progress({ status })` with a single
status string (no other fields; only `status` is documented on the v2 releases
verified here). Emission
is throttled to one update per 150 ms within a phase; the first status, any
phase change and the final status are sent immediately, and identical
consecutive statuses are dropped. Statuses are single-line, capped at 120
characters and never interpreted.

Reasoning appears as the fixed neutral status `Reasoning`; the thought chunk's
text is never read, capped, logged or forwarded (GLOBAL thought exclusion).

## Live activity panel

The package also exports a TUI entry (`exports["./tui"]` ->
`dist/tui/index.js`) that renders a live panel for the delegations in the
current OpenCode session. It is display-only: it never spawns Vibe, never
cancels a call, never approves a permission and writes nothing to disk.

- A panel in `session.panel` named `opencode-acp-client.vibe-activity` opens
  once per invocation when that invocation's OpenCode session is on screen; it
  never steals focus. `options.autoOpen: false` disables auto-open.
- `/vibe-activity` toggles it. The default bind is `ctrl+shift+v`;
  `options.keybind` overrides it, and a conflicting key degrades to the slash
  command plus a note in the panel.
- Keys while focused: up/down/page/home/end scroll, `[` and `]` select an
  invocation, Esc closes the panel.
- Content: status, current activity, plan (in place), live assistant text, tool
  activity with capped diffs, permissions as an informational list (the bridge
  still prompts), one usage line and the final summary.
- Transport: the server entry registers the RPC contract
  `opencode-acp-client.vibe-activity` and publishes sanitized events; the TUI
  entry subscribes, then replays `listInvocations`/`getSnapshot`/
  `getEventsAfter` and dedupes by `(invocationId, seq)`.
- Bounds: 200 events per invocation, 15 min retention for closed invocations,
  50 invocations, 32 MiB total, self-capped payloads. Nothing is persisted.

A broken TUI entry cannot break the tool: a load failure is logged and the
server entry keeps registering `delegate_to_mistral_vibe`.

Plugin options read from the same `options` object:

| Option | Default | Effect |
| --- | --- | --- |
| `concurrency` | `1` | Server slots; each slot is another `vibe-acp` process |
| `autoOpen` | `true` | `false` disables opening the panel automatically |
| `keybind` | `ctrl+shift+v` | Bind for the toggle command (slash command is unaffected) |

Full behaviour, event model, security notes and troubleshooting:
[vibe-live-activity.md](vibe-live-activity.md).

## Cancellation and timeouts

- The user's stop in OpenCode (Ctrl-C / abort) aborts `context.signal`. The
  plugin links that signal to its own controller; the facade turns the abort
  into `session/cancel` plus deny-all for pending permissions.
- `timeoutMs` (default 600000 ms) is an **execution cap armed for the prompt
  turn only**; spawn and `initialize` are bounded by the core's own timeouts
  (30 s startup, 120 s per ACP request).
- A separate permission clock (300000 ms, unref'd) bounds a pending approval.
  While an approval is pending the execution cap is **paused**, so a user who
  takes 300 s to decide does not burn the task budget.
- The subprocess is disposed per invocation in a `finally`, even when the call
  fails before a session exists. No orphan is left behind.

## Permissions

Every Vibe permission request (`session/request_permission`) is surfaced through
OpenCode's native permission prompt. Only one-time approval is possible:

- the ACP answer is capped at the request's own `allow_once`-class option, never
  `allow_always`/session/permanent/path-scoped;
- `save: []` is sent on every assert, so an OpenCode "always" reply cannot be
  persisted for this action;
- an ACP tool kind the mapping does not know (`search`, `think`, `fetch`,
  `switch_mode`, `other`, anything new) is denied **without** prompting;
- deny, abort, timeout, a missing one-time option or a broken assert all answer
  `cancelled`, which Vibe reads as deny.

Details: [plugin-security.md](plugin-security.md).

## Concurrency

Default `1`: one Vibe subprocess and one ACP session per invocation, one
invocation at a time. Set `options.concurrency` in the plugin entry to allow
more; a value that is not an integer >= 1 falls back to 1. Higher values cost
more Vibe usage and memory (one harness process each) and give no cross-call
state sharing.

## Troubleshooting

**The plugin is not listed / the tool is missing.**

- `package` must be an absolute path to the plugin **directory** and that
  directory must contain `package.json` with `name` and `exports`
  (`"." -> "./dist/index.js"`), plus a built `dist/index.js`.
- Re-run `npm install` inside `opencode-plugin/` after any root rebuild
  (the `file:..` dependency is a snapshot copy).
- Restart OpenCode. Config watchers on `/mnt/c` can take 5-10 s to notice a
  change; slow reloads and subscribe timeouts there are expected.

**`opencode plugin list` says "No plugins found".** Verified on 2.4.1: this command
misreports project-config local plugin directories even when the plugin loaded
and registered its tool. Do not use it as the primary check; use the probe
sequence in `docs/opencode-plugin-verify.sh`.

**`opencode --standalone <cmd>` never finishes.** Verified on 2.4.1: it starts a
private
server that SIGTERMs itself about 0.1 s after `listen`, before plugins load. Use
a long-lived `opencode serve --port N --hostname 127.0.0.1` and point the CLI at
it with `opencode api get <route> --server <url>`; that is what the verify
script does.

**`opencode api ... --server <url>` fails with "requires a password".** Verified
on 2.4.1: `opencode serve` always enforces Basic auth (`opencode:<password>`). With no
password configured it generates a random one and prints it only to the server
log, and the CLI then refuses every call with exit 1 and
`Server at <url> requires a password; set OPENCODE_PASSWORD` (cause: 401). Set
`OPENCODE_SERVER_PASSWORD` (serve side) and `OPENCODE_PASSWORD` (CLI side) to
the same value, exactly as `docs/opencode-plugin-verify.sh` does in its isolated
environment. This is why a bare `opencode api get /api/plugin --server <url>`
looks like "the server never answered".

**`GET /api/plugin` returns `data: []` although the plugin is loaded.** Verified
on 2.4.1: this endpoint does not report config-declared local plugin directories, so it
cannot prove readiness or plugin loading. Use the authenticated `/api/info`
for readiness and the probe plugin's `ctx.tool.list()` for loading; both are
what `docs/opencode-plugin-verify.sh` does (pinned by
`opencode-plugin/tests/integration/serve-readiness.test.ts`).

**Verify the exact tool id** with a probe plugin calling `ctx.tool.list()`; the
verified v2 releases have no `/api/tool` route, so there is nothing to query over HTTP. Expect exactly
`delegate_to_mistral_vibe` and no namespaced variant
(`<something>_delegate_to_mistral_vibe`).

**The call fails with `invalid working directory`.** The session location could
not be read or is not an absolute existing directory. The plugin fails closed
and never falls back to the plugin-instance directory.

**The call fails with an ACP or `vibe-acp` error.** Check discovery and auth with
`node dist/cli/main.js --check` from the repository root, and Vibe's own setup
(`vibe --setup`). The plugin adds no credential handling.

**No permission prompt appears and the call fails.** Unknown ACP tool kinds are
denied without prompting by design; if OpenCode's own policy denies the mapped
action, Vibe receives `cancelled`.

**Delegation returns `failed` quickly.** Read the `reason` line: a missing
`vibe-acp`, an unauthenticated harness, a denied permission and a
`session/new` refusal all surface there, with the observed tool calls below it.

**The activity panel does not appear.** The TUI entry loads separately from the
server entry. Check that `dist/tui/index.js` exists and that `package.json`
exports `"./tui"`; `/vibe-activity` is the guaranteed way to open the panel. If
the slash command is unknown, the TUI entry did not load (look for a
`stage=read`/`stage=setup` warning for this package in `opencode.log`); the
tool and the server plugin keep working. Auto-open also requires the matching
session to be on screen. See
[vibe-live-activity.md](vibe-live-activity.md).

**The shortcut does nothing.** Another command owns the key; the panel notes the
conflict and `/vibe-activity` still works. Set `options.keybind` to a free key.

**Slow reloads on `/mnt/c`.** Watchers there can take 5-10 s. Start OpenCode
with `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true` and restart manually after
a rebuild.

## Manual live end-to-end test (billable - not automated)

**WARNING: this consumes Mistral Vibe usage and is never run by CI, a script or
an automated test.** Only run it when you explicitly want a live model prompt.

1. Complete the install above and restart OpenCode.
2. In an OpenCode session in a scratch project, ask the orchestrator to
   delegate a small read-only task, for example: "Delegate to Mistral Vibe:
   read `package.json` and summarize the scripts."
3. Expected: one approval prompt for the read, at least one progress line, the
   Vibe activity panel opening in the session (no reasoning text, only the
   neutral `Reasoning` indicator), then a report with `status: completed`,
   `stop reason: end_turn`, a configured `vibe:` line,
   `verified by ACP diff content: 0` and `no mutating tool call observed`.
4. Confirm no `vibe-acp` process remains (`pgrep -af vibe-acp`).

The panel procedure, including toggling and closing it mid-delegation, is the
same manual test in [vibe-live-activity.md](vibe-live-activity.md); neither is
run by an automated test.

A write task additionally exercises the edit prompt and should show the path
under the verified section when Vibe sends ACP diff content.

## Known limitations

- **F2:** Vibe 3.1.2 local mode runs its own builtin tools
  (`file_system.read_file`, `file_system.edit`, `file_system.bash`, ...) inside
  the Vibe process under the OS permissions of the user. The ACP `fs/*` and
  `terminal/*` handlers, and the workspace containment here, are **not** invoked
  for those tools and do not sandbox them. The control point is Vibe's own
  permission system, surfaced through the bridge. See
  [plugin-security.md](plugin-security.md) and [SECURITY.md](../SECURITY.md).
- One subprocess and one ACP session per invocation: nothing is shared between
  delegations (no conversation state, no memory, no follow-up). A task must be
  self-contained.
- Concurrency default 1; each additional slot is another harness process.
- Two separate clocks: execution cap default 600 s and permission wait default
  300 s. The permission wait pauses the execution cap, but neither is unlimited.
- Progress is status text only; Vibe's output is not streamed into the OpenCode
  conversation. The activity panel is a separate live view, not conversation
  content.
- The activity panel is verified by unit, RPC, loading and fake-agent e2e tests,
  but it has not been observed during a live model prompt.
- The report is text, capped, and test results are explicitly unverified over
  ACP.
- After a cancel, the store-level turn-closed gate stops the session from
  accepting new updates, but a late Vibe notification can still reach the run
  log, so the report text may contain trailing output. The status is derived
  from the prompt result and the abort, not from the last update.
- The version gate accepts any OpenCode v2 major, but the Windows connection's
  own binary has only been driven through the version-gate stage of
  `docs/opencode-plugin-verify.sh`: the later stages hand an MSYS-style path to
  `node`, which Git Bash rewrites, so they were last run to completion on Debian
  WSL (OpenCode 2.4.1). No stage depends on POSIX-only behavior by design.
- Live coverage so far is one read-only delegation (2026-12-11, default
  model). A write delegation, a per-call `model` selection, and watching the
  activity panel during a live prompt are still unobserved live.

## Related documents

- [plugin-security.md](plugin-security.md) - trust boundary, F2, bridge
  guarantees, environment allowlist, lifecycle.
- [vibe-live-activity.md](vibe-live-activity.md) - live activity panel:
  commands, options, event model, bounds, security notes, manual smoke test.
- [architecture.md](architecture.md) - shared core facade, component map, module
  interfaces.
- [acp-compatibility.md](acp-compatibility.md) - ACP v1 wire surface.
- [troubleshooting.md](troubleshooting.md) - standalone client failures.
- [SECURITY.md](../SECURITY.md) - security model, including the plugin section.
