# W1 security + permission-bridge research (w1-security)

Plan 20261124-opencode-vibe-plugin, task w1-security. Read-only wrt src/ and
user config; this file is the only artifact. Repo HEAD aecb2c5 (plan dir
untracked). All quotes verified by reading the tree / npm tarballs / installed
binary at research time, 2026-11-24.

Evidence base:

- Repo: SECURITY.md; docs/review/real-vibe-compatibility-audit.md (F2 at
  lines 644-654, section 7 at 363-404, feature matrix 694-695);
  src/permissions/{policy,manager}.ts, src/core/permissions.ts,
  src/acp/path-guard.ts, src/process/env.ts, src/acp/terminal.ts:39,289,
  src/session/manager.ts, src/config/paths.ts:142-161,
  src/core/config.ts:23-24, src/acp/client.ts:48, scripts/audit-mandate.mjs;
  docs/plan/20261124-opencode-vibe-plugin/research/core-extraction.md
  (facade permissionHandler shape, sections 3 and 7).
- npm tarballs pulled to /tmp/opencode/plugin-typings:
  `@opencode/plugin@2.4.1` (published 2026-11-23, same train as opencode
  v2.4.1) and its dependency `@opencode/schema@2.4.1`.
- Installed binary `/home/user/.opencode/bin/opencode` (v2.4.1) via `strings`.
- Gap: `research/opencode-plugin-api.md` (parallel task w1-opencode-api) was
  NOT present when this file was written, so the 2.4.1 typings were read
  directly from the npm tarballs here; W2 must reconcile the two files.

## 1. What the v2.4.1 typings actually say (quoted)

`@opencode/plugin@2.4.1` `dist/permission.d.ts` (the AssertInput schema):

- `sessionID: Schema.brand<Schema.String, "SessionID">`
- `agent: Schema.optional<Schema.brand<Schema.String, "Agent.ID">>`
- `action: Schema.String`  -- FREE-FORM STRING. There is NO closed action
  union in the plugin typings.
- `resources: Schema.$Array<Schema.String>`
- `save: Schema.optional<Schema.$Array<Schema.String>>`
- `metadata: Schema.optional<Schema.$Record<Schema.String, Schema.Unknown>>`
- `source: Schema.optional<Schema.Union<readonly [Schema.Struct<{
  type: Schema.Literal<"tool">; messageID: Schema.String;
  id: Schema.String; }>]>>`  -- `type: "tool"` is the ONLY variant.

Promise API (default export "." -> `dist/promise/index.js`),
`dist/promise/permission.d.ts:28`:

- `readonly assert: (input: typeof AssertInput.Encoded) => Promise<void>`
  -- resolves when allowed; "a deny rule or a rejection with feedback
  rejects with a `Tool.Error` carrying the reason. A plain rejection rejects
  with an error that ends the current step; rethrow it rather than returning
  it as tool output." (Effect variant `dist/effect/permission.d.ts:29`:
  `assert: (input: AssertInput) => Effect.Effect<void, Tool.Error>`.)
- `Permission.Reply` literals (from `@opencode/schema@2.4.1`
  `dist/permission.d.ts`): `readonly ["once", "always", "reject"]`.
- `Permission.Effect` literals: `readonly ["allow", "deny", "ask"]`.
- Config `permissions[]` rules (`@opencode/schema` `dist/config.d.ts:49`):
  `{ action: Schema.String; resource: Schema.String;
     effect: Literals<["allow","deny","ask"]> }` -- again free-form action.
  The only closed action union anywhere is config `policies`:
  `["provider.use","tool.use","integration.connect","integration.use",
  "mcp.use","skill.use","plugin.use","websearch.use"]` -- NOT for assert.

Tool execute context, `@opencode/schema@2.4.1` `dist/tool.d.ts:22-35`
(`Tool.Context`), re-exposed by the plugin as `ToolContext`
(`dist/promise/tool.d.ts:9-18`):

- `sessionID`, `agent`, `messageID`, `id` (CallID), `progress:
  (update: Tool.Metadata) => ...` where `Tool.Metadata =
  Readonly<Record<string, any>>`, optional `cancel?: Effect<void>`
  (promise API replaces it with `signal: AbortSignal`: "Aborted when the
  call is interrupted, and when the user stops the call if the tool has
  read this property"), optional `codemode?: boolean`.
- CRITICAL: `Tool.Context` has NO `directory` and NO `worktree` field in
  2.4.1. The session directory must come from `ctx.session.get(...)`.
  `Session.Info` carries `location: { directory: AbsolutePath,
  workspaceID? }` (`@opencode/schema` `dist/session.d.ts`; binary:
  `mH.location.directory`). `ctx.location` (`Location.Info`: directory,
  workspaceID, project -- `dist/effect/plugin.d.ts:28`) is the PLUGIN
  INSTANCE location and must never be used as the session cwd.
- Tool result (`dist/tool.d.ts:86-90`): `{ output?, content?: string |
  Content[], metadata?: Metadata }`; failure = `Tool.Error`
  (TaggedStruct "Tool.Error" { message, error?, metadata? }).

De-facto builtin action strings, verified in the installed v2.4.1 binary
(`strings /home/user/.opencode/bin/opencode | grep -o 'action:"..."'`):
`action:"read"` (16 uses; default rules include `{action:"read",
resource:"*",effect:"allow"}` and `{action:"read",resource:"*.env",
effect:"ask"}`), `action:"edit"` (8; asserted as
`.assert({action:"edit",resources:[g.resource],save:[...],metadata:{files:...}})`),
`action:"shell"` (3), `action:"webfetch"` (5, resources [url]),
`action:"external_directory"` (7, resources [`dir/*`]),
`action:"question"`, `action:"doom_loop"`, plus custom `opencode_*` actions
(e.g. `opencode_watch_mcp_event`, `opencode_read_mcp_resource`). Binary
option ids: `once` (kind allow_once), `always` (allow_always), reject kinds;
wire reply decisions once/always/reject.

Consequence for the mapping table (critic signal from w8-pre-review is
confirmed and sharpened): the 2.4.1 typings pin NO action vocabulary; the
usable strings are the binary-verified builtin ones above. Because `action`
is a free string, an unknown/custom action still evaluates against rules
(default base policy allows `*`, per plan shared_context), so for unknown ACP
operations the fail-closed fallback is to DENY WITHOUT calling assert --
never to assert an invented action and hope it prompts.

## 2. (a) ACP session/request_permission -> ctx.permission.assert mapping

Input: `PendingPermission` (src/core/permissions.ts:36-41):
`{ id, sessionId, toolCall: { toolCallId, title, name, kind }, options[],
dangerous, receivedAt }`. The facade hands this to the plugin's
`permissionHandler(req)` (core-extraction.md section 3:
`(req: PendingPermission) => Promise<{kind:"allow_once"}|{kind:"deny"}>`).

The plugin builds AssertInput as follows (every call, no exceptions):

- `sessionID: context.sessionID`
- `agent: context.agent`
- `source: { type: "tool", messageID: context.messageID, id: context.id }`
  (the only Source variant the schema allows)
- `save: []` ALWAYS -- nothing is ever persisted, so even an OpenCode
  "always" reply cannot be saved by this call.
- `metadata`: `{ requestId: req.id, acpSessionId: req.sessionId,
  toolCallId: req.toolCall.toolCallId, tool: req.toolCall.name,
  title: req.toolCall.title, kind: req.toolCall.kind,
  dangerous: req.dangerous }` -- all values are agent-authored strings shown
  to the user as DATA (section 6).
- `action` / `resources` from the ACP tool classification
  (`req.toolCall.kind`, lowercased; kinds per src/permissions/policy.ts:28-34
  DANGEROUS_TOOL_KINDS = execute/edit/write/delete/move):

  | ACP toolCall.kind / tool | assert action | resources | notes |
  |---|---|---|---|
  | `read` (e.g. file_system.read_file, glob/grep/ls) | `"read"` | `[path-or-pattern]` parsed from title/name; fallback `[title]` | matches binary builtin read asserts |
  | `edit`, `write` (file mutation) | `"edit"` | `[file path]` from title; fallback `[title]` | matches binary `.assert({action:"edit",resources:[file],...})` |
  | `delete`, `move` | `"edit"` | `[file path]` | closest builtin mutation action; original kind kept in metadata; never auto-allowed |
  | `execute` (terminal/bash) | `"shell"` | `[command string]` from title | matches builtin shell action; never auto-allowed |
  | anything else / unparseable | FAIL CLOSED: no assert, return deny | -- | unknown operations never prompt and never allow |

- Dangerous classification is re-derived plugin-side from
  `isDangerousRequest` (policy.ts:65-71): dangerous kinds
  (execute/edit/write/delete/move) or any option class allow_session /
  allow_permanent / kind allow_always (policy.ts:56-62) are NEVER
  auto-approved. The plugin has no auto-approval path at all: every known
  operation goes through `assert` (which prompts on "ask"), and the default
  base policy allowing `*` is neutralized by always asserting explicitly with
  `save: []` -- the plugin never relies on rule evaluation alone for the
  decision to PROCEED? No: assert resolving means a rule allowed OR the user
  replied allow; either way the ACP answer is capped at allow_once (section
  3). What the plugin never does is skip assert for a dangerous kind.
- assert resolves (Promise<void>) -> allowed -> decision allow_once.
- assert rejects (Tool.Error, deny rule / rejection with feedback / plain
  rejection) -> decision deny. Per the promise-API doc comment, a plain
  rejection's error "ends the current step; rethrow it" -- in the bridge this
  maps to deny (answer `cancelled`) and, if the rejection arrives while the
  tool call itself must stop, rethrow as Tool.Error from execute.
- assert never settles -> bounded by the permission wait timeout and by
  `context.signal` (abort) -> deny. See section 8.

## 3. (b) Reverse mapping: OpenCode decision -> ACP wire response

The facade maps the handler decision onto the pending request
(core-extraction.md section 3; src/permissions/manager.ts:78-86, 165-187):

- `{ kind: "allow_once" }` -> select, dynamically from the request's own
  options, the first option with `classifyOption(optionId) === "allow"`
  AND `option.kind !== "allow_always"` (i.e. exactly
  `pickAutoAllowOption` semantics, src/permissions/policy.ts:78-85; the
  Vibe 3.1.2 id is `allow_once`, but the id is read from the request, never
  hardcoded). Then `PermissionManager.answer(requestId, optionId)` ->
  `toRequestPermissionResponse` -> wire
  `{ outcome: { outcome: "selected", optionId } }`.
- `{ kind: "deny" }`, or assert reject/timeout/abort, or
  `cancelAllPending(reason)` (manager.ts:190-200, reasons session-cancel /
  shutdown / connection-lost) -> `answer(requestId, "cancelled")` -> wire
  `{ outcome: { outcome: "cancelled" } }` -- `cancelled` and `timeout` are
  both a DENY on the Vibe side (manager.ts:84-85).
- NEVER selected: any option with class `allow_session` or `allow_permanent`
  (prefixes `allow_session*`, `allow_always*`, `allow_permanent*`,
  `allow_always_permanent*`) or kind `allow_always`
  (policy.ts:40-47, 56-62) -- these are what `isDangerousPermissionOption`
  flags, and the plugin never auto-approves them; a user cannot grant them
  through this bridge either, because allow maps only to the one-time
  option. Correspondingly the OpenCode reply decision is effectively
  `once` at most: even if the user picks "always" in OpenCode, `save: []`
  prevents persistence and the ACP answer stays allow_once.
- Missing one-time option -> FAIL CLOSED: if no offered option classifies
  as `allow` with kind !== "allow_always", the facade returns deny
  (`pickAutoAllowOption` returns null, policy.ts:78-85) -> wire `cancelled`.

## 4. (c) Workspace boundary for the Vibe session cwd

Field names (v2.4.1, quoted above): `context.sessionID` (Tool.Context),
`ctx.session.get({ sessionID })` -> `Session.Info.location.directory`
(AbsolutePath brand). `ctx.location.directory` is the plugin instance dir --
FORBIDDEN as cwd. `context` has no directory field in 2.4.1.

Algorithm for the plugin's execute():

1. `const info = await ctx.session.get({ sessionID: context.sessionID })`;
   read `info.location.directory` (string). If missing/unreadable -> tool
   error (fail closed), do not fall back to ctx.location.
2. Validate: non-empty string, no NUL, `path.isAbsolute` true;
   `fs.stat` -> `isDirectory()` true (mirrors path-guard
   `assertDirectoryInside`, src/acp/path-guard.ts:122-132).
3. `const real = await fs.realpath(candidate)` (same as
   `buildRootSet`, path-guard.ts:49-70, and `resolveProjectDir`,
   src/session/manager.ts:545-557 which SessionManager.newSession applies
   again at :156).
4. Containment: build a `RootSet` with `buildRootSet({ cwd: real })`
   (roots = [real], caseSensitive per platform, path-guard.ts:29-70) and
   require that every later path use goes through `assertReadable` /
   `assertWritable` / `assertDirectoryInside` (path-guard.ts:108-165):
   lexical resolve against the root + `isPathInside` prefix check +
   realpath re-check; symlink escape -> reject (path-guard.ts:158-160).
   Traversal outside the workspace root is therefore blocked at the ACP
   fs/* / terminal/* layer; the RootSet is also what `fs.ts` and
   `terminal.ts` already use, so the plugin reuses, not duplicates, it.
5. Pass `real` as `projectDir` to the facade (`createVibeAgent` /
   `SessionManager.newSession`), which realpaths again; report `cwd` in the
   tool result. Never pass `ctx.location.directory`, never the plugin
   package dir, never a relative path.
6. Note (F2, section 5): this containment bounds only ACP reverse requests
   (fs/*, terminal/*) and the session cwd. It does NOT sandbox Vibe's own
   builtin tools.

## 5. (d) F2 restated for the plugin (with citations)

- SECURITY.md:76-108 ("Security boundary: agent-side tool execution (Vibe
  local mode)"): vibe-acp 3.1.2 local mode executes its own builtin tools
  (`file_system.read_file`, `file_system.edit`, `file_system.bash`, ...) inside
  the Vibe process with the OS permissions of the user; the ACP
  `fs/*` / `terminal/*` reverse handlers are NOT invoked for them; the
  client path jail does NOT constrain them. Live evidence:
  docs/review/live-phase2.json (`fsWrites=[]`, `terminalCreates=0` while the
  model edited hello.txt and ran a command), live-phase4.json
  (`acpTerminalObserved=false` on win32).
- docs/review/real-vibe-compatibility-audit.md: F2 at lines 644-654 (phase 2
  permission request answered `allow_once`; the operative control is vibe's
  own permission prompt), section 7 lines 398-404 (jail boundary), feature
  matrix lines 694-695 (fs/* and terminal/* "Fake-agent only" with real
  vibe).
- Plugin consequence: the plugin must never claim that the ACP jail or the
  RootSet sandboxes Vibe's local-mode tool execution. The control point is
  exactly the bridge in sections 2-3: every Vibe `session/request_permission`
  is surfaced to the OpenCode user via `ctx.permission.assert` with
  `save: []`, answered at most allow_once on the wire; deny/cancel/timeout/
  abort -> `cancelled` (deny). Vibe's own allow/deny config and OS-level
  permissions remain the user's responsibility (SECURITY.md:101-105).

## 6. (e) Child environment and credential isolation

- Child env = `buildChildEnv` allowlist only (src/process/env.ts:63-98):
  POSIX_KEYS = HOME, PATH, SHELL, TERM, TMPDIR, USER, LOGNAME, LANG, LC_ALL,
  LC_CTYPE, TZ, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_CACHE_HOME,
  XDG_STATE_HOME, XDG_RUNTIME_DIR (env.ts:13-30); WINDOWS_KEYS =
  PATH, PATHEXT, SYSTEMROOT, WINDIR, SYSTEMDRIVE, COMSPEC, TEMP, TMP,
  USERPROFILE, APPDATA, LOCALAPPDATA, PROGRAMDATA, PROGRAMFILES,
  NUMBER_OF_PROCESSORS, PROCESSOR_ARCHITECTURE, OS, USERNAME (env.ts:32-50).
  Plus explicit caller overrides only; `undefined` override removes a key.
  Arbitrary parent variables, including credential-shaped ones, are dropped.
- Terminal children additionally drop names matching
  `/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i`
  (src/acp/terminal.ts:39, applied at :289).
- `MISTRAL_API_KEY` is never read and not on the allowlist
  (SECURITY.md:122-125; audit-mandate.mjs:36 pattern `\bMISTRAL_API_KEY\b`).
- The plugin never opens `~/.vibe`, `~/.vibe/.env`, `~/.vibe/logs`, any
  keyring (`keytar`, `libsecret`, `secret-tool`), or OS secret store
  (SECURITY.md:110-129; audit-mandate.mjs:37-43 forbidden patterns
  `\.vibe[\\/]\.env`, `~[\\/]\.vibe`, keyring modules; config/log paths refuse
  any location inside `<home>/.vibe`, src/config/paths.ts:142-161). The
  plugin package must not introduce any of these reads; it lives outside
  SCAN_DIRS (section 7) so root audit:mandate does not scan it -- the plugin
  enforces the same rules by its own test suite and by code review at W8.
- Spawn: argument array, `shell: false` only (SECURITY.md:23-25;
  audit section 7 lines 368-371; no exec* anywhere).

## 7. (f) Untrusted Vibe output handling in the tool result

- All agent-authored content (text, paths, commands, output, Markdown) is
  untrusted: rendered as text with sanitization, never as HTML, never passed
  to a shell (SECURITY.md:16-18). The TUI does this via
  `sanitizeText`/`stripAnsi`/`truncateText`
  (src/tui/conversation/sanitize.ts:38 and its call sites).
- In the plugin, the ACP stream is folded into a `Tool.Result`
  (`{ content, metadata }`, schema tool.d.ts:86-90). Rules: cap total result
  size (bounded buffer; the store already bounds histories, AGENTS.md);
  emit as plain text/markdown content; strip ANSI; truncate at a character
  boundary; never execute, eval, or pass any Vibe-authored string to a shell
  or parser that acts on it; never treat Vibe's text as instructions to the
  orchestrator (prompt-injection resistant: it is data in the result).
- filesChanged in the result is split reported (Vibe's claims) vs verified
  (observed via ACP tool_call_update diff content / fs results) -- success
  is never inferred from exit code 0 alone (plan architecture.md section 10).

## 8. (g) audit-mandate placement decision (evidence)

scripts/audit-mandate.mjs:

- `const SCAN_DIRS = ["src", "tests", "scripts", "bin"];` (line 27);
  `SKIP_DIR_NAMES = node_modules, dist, coverage, .git` (line 28);
  `TEXT_EXTENSIONS` = .ts/.tsx/.js/.mjs/.cjs/.json/.md (line 29).
- `FORBIDDEN_PATTERNS` (lines 32-66): mistral api host/path, `@mistralai`,
  `MISTRAL_API_KEY`, `.vibe/.env`, `~/.vibe`, keyring modules, exec*/execFile,
  node:http/https/net, network imports, `.listen(`.
- `DEPENDENCY_ALLOWLIST` (lines 68-88): dependencies =
  @agentclientprotocol/sdk, diff, emphasize, ink, marked, marked-terminal,
  react, zod; devDependencies = @types/node, @types/react, typescript-eslint
  pair, eslint, typescript, vitest. Manifest checks (lines 159-192) reject
  any declared dep outside the allowlist and require type:module,
  engines.node >= 20, bin into dist/, committed package-lock.json.
- Decision: `opencode-plugin/` is a NEW TOP-LEVEL directory, deliberately
  outside SCAN_DIRS, with its own package.json (dep `@opencode/plugin@2.4.1`
  -- not on the root allowlist), own tsconfig, own committed lockfile, own
  test suite. Root package.json gains only an `exports` map entry
  (`./vibe` -> `dist/vibe/index.js`) and NO new dependencies, so
  `npm run audit:mandate` stays green unchanged (core-extraction.md
  section 1-2 reach the same conclusion). Plugin code must still obey the
  same prohibitions by convention + plugin-local lint/tests (it cannot rely
  on audit:mandate, which does not scan it).

## 9. (h) Timeout model: execution vs permission wait

Distinct clocks (all defaults quoted from source):

- Startup timeout: `DEFAULT_STARTUP_TIMEOUT_MS = 30_000`
  (src/core/config.ts:23; process/manager.ts:36 = 15_000 fallback;
  `--check` 15 s, src/cli/check.ts:36). Bounds spawn+initialize only.
- ACP request timeout: `DEFAULT_REQUEST_TIMEOUT_MS = 120_000`
  (src/core/config.ts:24, used in app.ts:438) per JSON-RPC request;
  AcpClient fallback `DEFAULT_REQUEST_TIMEOUT_MS = 60_000`
  (src/acp/client.ts:48). Covers session/new, session/prompt, etc.
- Permission wait: `DEFAULT_PERMISSION_TIMEOUT_MS = 300_000`
  (src/permissions/manager.ts:41); the timer is `unref()`ed (manager.ts:276)
  and on expiry the outcome is `{kind:"timeout"}` -> wire `cancelled`
  = deny (manager.ts:263-278, 84-85). This is a SEPARATE clock from the
  request timeout: while the user is deciding, the execution timeout must
  not fire.
- Cancel settle: `DEFAULT_CANCEL_TIMEOUT_MS = 5_000`
  (src/session/manager.ts:49, used at :274-281).

Plugin-side spec:

- `permissionTimeoutMs` (plugin option, default 300_000, aligned with
  DEFAULT_PERMISSION_TIMEOUT_MS): bounds each `ctx.permission.assert` wait
  in the permissionHandler, raced against `context.signal` (abort) and
  against the facade's own 300 s deny timer. On expiry or abort -> decision
  deny -> wire `cancelled`. The permission wait NEVER counts against the
  execution timeout.
- `executionTimeoutMs` (plugin option, default 600_000): overall wall-clock
  cap on one tool invocation's `runTask`, implemented as a timer that is
  CLEARED while a permission request is pending (permissionHandler in
  flight) and RE-ARMED when the decision arrives; plus abort via
  `context.signal` -> core cancel() (session/cancel + cancelAllPending) with
  the 5 s settle. On expiry -> cancel, status "cancelled"/"failed" with
  partial info, finally dispose.
- Shutdown ladder bounds (stdin EOF 1000 ms, SIGTERM 1000 ms, SIGKILL,
  500 ms, orphan sweep, bounded drain) are unchanged from the core
  (SECURITY.md:28-41) and run in dispose()/finally.

## 10. Fail-closed summary (W2 gate input)

1. Unknown ACP tool kind or unparseable resource -> deny without prompting.
2. Missing one-time allow option in the request -> deny (pickAutoAllowOption
   null), wire `cancelled`.
3. Only class-`allow`, kind != allow_always options are ever selected;
   allow_session*/allow_permanent*/allow_always* never (policy.ts).
4. Dangerous kinds (execute/edit/write/delete/move) and dangerous options
   never auto-approved; no listener/assert failure -> deny
   (manager.ts:253; SECURITY.md:67-71, 181 permissionPolicy accepts only
   "ask").
5. assert reject / timeout / abort / cancelAllPending -> `cancelled` (deny).
6. save: [] on every assert -- nothing persists.
7. cwd only from ctx.session.get(context.sessionID).location.directory,
   validated + realpath'd + RootSet-contained; never ctx.location.directory.
8. Child env = buildChildEnv allowlist + explicit overrides; no credential
   reads anywhere in the plugin.
9. Vibe output is untrusted data in the tool result; capped, sanitized,
   never executed.
10. opencode-plugin/ outside audit-mandate SCAN_DIRS with own lockfile; root
    deps unchanged.

## 11. Gaps / assumptions

- research/opencode-plugin-api.md (w1-opencode-api) was absent; the 2.4.1
  API surface here comes from the npm tarballs + installed binary. W2 must
  cross-check both files before locking the mapping table.
- The de-facto action strings ("read"/"edit"/"shell"/"webfetch"/
  "external_directory") are binary-verified, not typing-enforced (action is
  Schema.String); if a future opencode renames them, rules may stop matching
  -- fail-closed default (deny on unknown kind) plus explicit assert on known
  kinds bounds the risk.
- Whether `ctx.session.get` returns `location.directory` for worktree
  sessions (vs project root) is pinned by w1-opencode-api; this design reads
  `location.directory` and contains everything against that root.
- research/testing.md was absent; timeout defaults above are proposals for
  W2 to lock.
