# Plugin security model

This file states the security properties of the OpenCode plugin
(`opencode-plugin/`, tool `delegate_to_mistral_vibe`) that plugs Mistral Vibe
into OpenCode. It extends [SECURITY.md](../SECURITY.md) and does not replace it;
where the two differ, the stricter statement wins and this file is corrected.

The plugin is a thin adapter over the shared ACP core in `src/vibe/`. It adds no
agent loop, no model routing, no credential access, no network server and no
shell-string execution. It exposes one tool and one permission bridge.

## 1. F2 restated: what the workspace boundary does not sandbox

The ACP path jail and the session-workspace containment constrain only requests
that Vibe routes back to the ACP client. They do **not** sandbox Vibe's own
tools. This is finding F2 of
[review/real-vibe-compatibility-audit.md](review/real-vibe-compatibility-audit.md),
restated here for the plugin:

- `vibe-acp` is a separate process. In its local mode (verified against Vibe
  3.1.2, 2026-11-24) it executes its own builtin tools - `file_system.read_file`,
  `file_system.edit`, `file_system.bash` and the rest - inside the Vibe process,
  with the direct filesystem and process access of the user who started it.
- The ACP reverse handlers `fs/read_text_file`, `fs/write_text_file` and
  `terminal/*` are **not** invoked for those builtin tools. Live evidence: in
  `docs/review/live-phase2.json` the model edited `hello.txt` and ran a command
  while `fsWrites=[]` and `terminalCreates=0`; the Vibe session log for that turn
  names `file_system.read_file`, `file_system.edit` and `file_system.bash`. On
  win32 the same run recorded `acpTerminalObserved=false`
  (`docs/review/live-phase4.json`).
- Therefore neither `src/acp/path-guard.ts` nor the plugin's
  `resolveSessionCwd` containment sandboxes Vibe's local tool execution. The
  plugin **never claims otherwise**, in this repository or in its tool
  description.
- The control point is Vibe's own permission system, surfaced through the
  bridge in section 2. Vibe's own allow/deny configuration and OS-level
  permissions remain the user's responsibility, exactly as stated in
  SECURITY.md ("Known limitations").

Consequence for an OpenCode user: delegating a task grants Vibe the ability to
act as your OS user inside (and, if Vibe's own policy allows it and its tools
reach outside the workspace, beyond) the session workspace, subject only to the
approvals you see. Run OpenCode and Vibe under an account you would trust with
the project, and use Vibe's own restrictions or a container/VM when that is not
enough.

## 2. Permission bridge guarantees

Every Vibe `session/request_permission` reaches the OpenCode user through
`ctx.permission.assert` (`opencode-plugin/src/permission-bridge.ts`). The
guarantees:

- **Mapping is fixed.** `read` maps to `read`; `edit`, `write`, `delete` and
  `move` map to `edit`; `execute` maps to `shell`
  (`permission-bridge.ts:98-117`). The resource is the request's own title (or
  tool name), passed as data, never parsed.
- **Unknown kinds fail closed without prompting.** Anything else (`search`,
  `think`, `fetch`, `switch_mode`, `other`, and any kind added later) returns
  `null` from the mapping table and is denied without calling `assert`
  (`permission-bridge.ts:168-171`). Prompting would resolve under OpenCode's
  base policy, which allows `*`, and could grant an operation this bridge does
  not understand.
- **`allow_once` is the only grant reachable.** The bridge resolves
  `{ kind: "allow_once" }` and the facade selects, from the request's own
  options, the first option whose classification is allow **and** whose kind is
  not `allow_always` (`src/vibe/index.ts:254-284`, `pickAutoAllowOption` in
  `src/permissions/policy.ts`). `allow_session*`, `allow_permanent*` and
  `allow_always*` are never selected, and no option id is hardcoded.
- **Nothing is persisted.** Every assert carries `save: []`
  (`permission-bridge.ts:127-155`), so even an OpenCode "always" reply cannot
  become a stored approval for this action; the next request asks again.
- **Dangerous operations are never auto-approved.** There is no auto-approval
  mode anywhere in the plugin or the facade. `dangerous` is passed in assert
  metadata for the UI only.
- **Everything else denies.** An assert rejection (OpenCode deny /
  `Tool.Error`), a timeout (300000 ms, unref'd, so a pending approval never
  holds the host process open), an abort, a missing one-time option or a
  throwing assert all produce `cancelled`, which Vibe reads as deny
  (`permission-bridge.ts:183-229`).
- **One wait clock.** While an assert is pending the execution cap is paused
  and resumed afterwards (`opencode-plugin/src/execute.ts:131-160`), so
  deciding for minutes does not silently kill the task, and an unanswered
  approval still expires.

The bridge is the only path from a Vibe request to an OpenCode decision. The
plugin does not answer permissions itself, does not keep an allow-list and does
not add a policy file.

## 3. Workspace boundary

The Vibe session cwd is the OpenCode session workspace, resolved in
`opencode-plugin/src/cwd.ts`:

- The authority is `ctx.session.get({ sessionID }).location.directory`.
  `ctx.location.directory` is the plugin-instance directory and is **never**
  used as a cwd.
- The candidate must be non-empty, NUL-free, absolute, exist and be a directory
  (`requireDirectory`, `cwd.ts:81-106`), then it is resolved with `realpath`.
- An optional `input.cwd` is resolved against that root, must stay inside it
  lexically **and** after `realpath`, so a symlink that escapes the workspace is
  rejected (`cwd.ts:39-79`).
- Any failure throws a `Tool.Error`: the call fails closed instead of guessing a
  workspace. There is no fallback to the plugin directory, the process cwd or a
  relative path.
- Scope, honestly stated: this bounds the `session/new` cwd and every later
  ACP `fs/*` / `terminal/*` request through the existing path guard. It does
  **not** bound Vibe's builtin tools (section 1).

## 4. Child environment and credentials

- The Vibe child gets `buildChildEnv` only: HOME, PATH, SHELL, TERM, TMPDIR,
  USER, LOGNAME, LANG, LC_ALL, LC_CTYPE, TZ, XDG_* on POSIX, the platform
  shims on Windows, plus explicit caller overrides
  (`src/process/env.ts:13-50`). Arbitrary parent variables, including
  credential-shaped ones, are dropped.
- Terminal children spawned through ACP additionally drop names matching
  `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH` (`src/acp/terminal.ts`).
- `MISTRAL_API_KEY` is not on the allowlist, is never read, and there is no
  option that forwards it.
- The plugin never opens `~/.vibe`, `~/.vibe/.env`, `~/.vibe/logs`, a keyring
  (`keytar`, `libsecret`, `secret-tool`) or an OS secret store. Config and log
  paths refuse any location inside `<home>/.vibe` (`src/config/paths.ts`).
- Spawning is an argument array with `shell: false`. `exec*` is forbidden
  everywhere, including the plugin.

## 5. Lifecycle and orphan prevention

- **One `vibe-acp` per invocation.** Each call owns its own process manager,
  ACP client, session manager, state store and permission manager; nothing is
  shared between delegations. A completed, failed, cancelled or timed-out call
  tears its own subprocess down.
- **Per-invocation cleanup only in `finally`.** `dispose()` is bounded and
  idempotent (the same ladder as the standalone app: close stdin, wait, SIGTERM
  the group, wait, SIGKILL the group, drain), and the concurrency slot is
  released regardless of how the call failed
  (`opencode-plugin/src/execute.ts:202-208`).
- **Exactly one global handler.** The plugin registers one exit-only reap guard
  through the facade (`installReapOnlyGuard`,
  `opencode-plugin/src/index.ts:69`), removed when the plugin unloads. It adds
  one `process.on("exit")` listener that SIGKILLs live child trees. There are
  **no** `SIGINT`/`SIGTERM`/`SIGHUP` handlers in the plugin, no
  `process.exitCode` mutation and no `process.on(` call sites outside that
  guard. Consumer A (`src/cli/main.ts`) keeps the full `installExitGuards`
  unchanged; the split is the `reapOnly` option in
  `src/process/manager.ts:247-276`.
- **No orphan risk from a failure before spawn.** `createVibeAgent` disposes
  its own partial state on a startup failure, so a discovery, spawn or
  `initialize` failure leaves no process behind.
- **The host process is never killed.** The guard only reaps children.

## 6. Untrusted Vibe output

All Vibe-authored content (text, titles, paths, commands, diff text, plan
entries) is untrusted:

- it is emitted as plain text/Markdown content in the tool result, never as
  HTML, never passed to a shell, never `eval`ed (`opencode-plugin/src/result.ts`);
- ANSI escape sequences and control characters are stripped, newlines
  normalised, and every section is capped; the whole report is capped at 24000
  characters at a character boundary (`result.ts:422-453`);
- progress lines are collapsed to one line and capped at 120 characters
  (`opencode-plugin/src/progress.ts:200-216`);
- the `FINAL RESPONSE` section is explicitly labelled as untrusted data, so an
  orchestrator does not read Vibe's text as its own instructions
  (prompt-injection resistance: it is data in a result, not a system message);
- status is derived from the ACP prompt result, the abort signal and the
  execution timer, never from Vibe's prose and never from a process exit code;
- verified file changes come only from real ACP diff content; Vibe's claims
  are reported separately and never promoted to verified.

Scope: this section covers untrusted output in the tool result and the progress
line. The `activity` events broadcast over RPC are a separate path; their
sanitize layering is documented in the header of
`opencode-plugin/src/activity/sanitize.ts` and in
[architecture.md](architecture.md) sections 2.3 and 9.6. Those events reach
every client on the same `opencode serve` instance and are fully stripped,
redacted and capped by layer 1 (core mapper) and layer 2 (store append) before
`emit`; the layer-2 fast path only skips a repeat strip/redact pass for an event
the core facade marked, and the result is pinned byte-identical to the full pass
by the equivalence tests. See also
[vibe-live-activity.md](vibe-live-activity.md) ("Two sanitization layers",
"Broadcast honesty").

## 7. Build-time enforcement placement

- `scripts/audit-mandate.mjs` scans `src`, `tests`, `scripts` and `bin`
  (`SCAN_DIRS`), so `opencode-plugin/` is outside that scan by placement. Root
  dependencies are unchanged (the plugin has its own `package.json` and private
  `node_modules`).
- `eslint .` ignores only `dist`, `node_modules` and `coverage`, so the plugin
  sources are linted by the same mandate rules as the root: no network modules,
  no `exec*`, no `@mistralai/*`, no `MISTRAL_API_KEY` read, no keyring modules.
- The plugin cannot import `src/tui/` or `src/cli/` without breaking
  `tests/unit/vibe-imports.test.ts`, which enforces the import direction for the
  facade both consumers share.
- The plugin's own suite is the remaining enforcement: unit tests, fake-agent
  integration, concurrency/isolation tests and the headless loading test.

## 8. Residual risks

- Vibe's builtin tools are not sandboxed by this repository (F2, section 1).
- Permission approvals are a UI-level control. They depend on the harness
  honouring `session/request_permission`; a malicious or broken harness could
  act without asking. Run only the official harness from a trusted install.
- Delegated work is billable and unbounded in effect: approving an `execute`
  request lets Vibe run that command as you, inside the session workspace by
  Vibe's own policy, not by this plugin's containment.
- OpenCode itself decides whether and when the orchestrator calls the tool; the
  plugin does not intercept other tools, sessions or agents.
- The plugin's headless verify sequence was last run to completion on Linux
  (Debian WSL); on the Windows host it was driven through the version-gate
  stage, because Git Bash rewrites the MSYS-style path the later stages hand to
  `node`. Windows OpenCode is in scope: the gate accepts any OpenCode v2 major
  on either connection (see
  [opencode-plugin.md](opencode-plugin.md#supported-versions)).

## 9. Reporting

Report plugin security issues the same way as any other issue in this
repository (see SECURITY.md, "Reporting a security issue"). Do not include API
keys, tokens, the contents of `~/.vibe`, or unredacted delegation reports that
may embed them.
