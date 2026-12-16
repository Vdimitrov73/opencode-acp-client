# W1 testing strategy: fake-agent, plugin-loading, isolation, live (w1-testing)

Plan 20261124-opencode-vibe-plugin, task w1-testing. Read-only wrt src/, tests/
and user config; this file is the only artifact. ASCII only.

## 0. Evidence base and assumptions

- `tests/fake-agent/README.md` + `tests/fake-agent/fake-agent.mjs` (scenarios
  default/stream/permission/fs/fs-escape/terminal/cancel/error/crash/
  unknown-update/no-caps + forget-session/log-requests modifiers;
  FAKE_AGENT_LOG/FAKE_AGENT_EVENTS/FAKE_AGENT_LOG_RESET/FAKE_AGENT_FS_PATHS;
  wire handlers at fake-agent.mjs:568-701; prompt dispatch :651-682).
- `vitest.config.ts`: include `tests/**/*.test.ts(x)`, testTimeout/hookTimeout
  30_000, passWithNoTests. `package.json` scripts: unit = vitest run tests/unit,
  integration = vitest run tests/integration, audit:mandate =
  scripts/audit-mandate.mjs.
- `scripts/audit-mandate.mjs`: SCAN_DIRS = ["src","tests","scripts","bin"]
  (line 27); opencode-plugin/ is outside it (security-permissions.md section 7).
- `eslint.config.mjs:109`: root `eslint .` ignores only dist/node_modules/
  coverage, so a future opencode-plugin/ IS linted by the root mandate rules;
  the plugin must obey them (no net/http, no exec*, no keyrings, no
  MISTRAL_API_KEY) or W4 must add an ignore entry. Root vitest include is
  `tests/**` only, so plugin tests under opencode-plugin/tests are never picked
  up by root suites.
- `tests/integration/helpers/client-runner.mjs`: pattern for spawning the app
  in its own OS process with FAKE_AGENT_LOG/FAKE_AGENT_EVENTS env, killing it
  (SIGKILL) and asserting the agent child dies (no orphans). Reuse this pattern
  for plugin crash/shutdown tests.
- research/opencode-plugin-api.md (headless verification, /tmp/opencode
  artifacts, no /api/tool route in 2.4.1, isolation env vars), research/
  security-permissions.md (timeout split 300 s permission vs 600 s execution,
  5 s cancel settle, fail-closed list, audit placement), research/
  core-extraction.md (facade dispose semantics, installReapOnlyGuard,
  import-graph test spec, d18b70b gate at src/state/store.ts:87,127,140,190-199
  and src/session/manager.ts:235).
- ASSUMPTION on "acceptance criteria (8)-(16)": plan.yaml rev 1 stores
  acceptance_criteria per task; the orchestrator's plan-level numbered list
  (19 items per task w8) is not stored in the repo. Section 9 maps the
  testing-relevant criteria slice (8)-(16) by content to the acceptance
  statements of tasks w1-testing/w3/w4/w5/w6 and the plan decisions; if the
  orchestrator's numbering differs, the mapping table still covers every
  testing-relevant criterion statement present in plan.yaml.

## 1. Where tests live (criterion g)

- Root (consumer A + facade): `tests/unit/vibe-imports.test.ts` (import-graph
  no-tui/no-cli enforcement, spec in core-extraction.md section 6),
  `tests/unit/vibe-*.test.ts` for facade units, `tests/integration/*.test.ts`
  extended with new fake-agent scenarios, all under the existing
  vitest.config.ts (30 s timeouts, temp dirs). Root tests/ stays audit-clean:
  fake-agent.mjs remains plain lint-clean .mjs under the root mandate rules.
- Plugin (consumer B): new top-level `opencode-plugin/` package with its own
  `package.json` (dep `@opencode/plugin@2.4.1` pinned, plugin-local
  node_modules wins per opencode-plugin-api.md (b)), `tsconfig.json`,
  committed lockfile, `vitest.config.ts` with `include: ["tests/**/*.test.ts"]`,
  `testTimeout: 30_000`, `hookTimeout: 30_000`, `passWithNoTests: true`, and
  tests under `opencode-plugin/tests/` (unit/, integration/). Root vitest
  include `tests/**` never matches; audit:mandate SCAN_DIRS never scans it;
  root `eslint .` does lint it, so plugin sources obey the same mandate rules
  (or W4 adds `opencode-plugin/**` to eslint ignores -- decision at W2).
- fake-agent reuse: plugin integration tests spawn the ROOT fake-agent
  read-only: resolve `<repo>/tests/fake-agent/fake-agent.mjs` from the plugin
  test via `import.meta.url` (`../../tests/fake-agent/fake-agent.mjs`) and
  spawn `process.execPath [fakeAgentPath, "--scenario", ...]` with stdio pipes
  and FAKE_AGENT_LOG/FAKE_AGENT_EVENTS pointing into the per-test temp dir
  (client-runner.mjs pattern). New scenarios are added to the root
  tests/fake-agent/fake-agent.mjs at W6 (owned file per plan; root suites stay
  green, README scenario table updated in the same commit). Fallback if the
  relative import ever breaks packaging: copy the file into
  opencode-plugin/tests/fixtures/ -- but prefer read-only reuse so there is
  exactly one fake-agent implementation.
- Every test uses temp dirs (fs.mkdtemp under os.tmpdir() or /tmp/opencode),
  asserts process cleanup (no orphan agent processes: after dispose, child pid
  is gone -- client-runner pattern), and never writes outside the temp dir.

## 2. (a) fake-agent scenario -> plugin-path mapping + NEW scenarios

Existing scenarios reused as-is (wire behaviour quoted from fake-agent.mjs):

| fake-agent scenario | plugin path covered | assertions |
|---|---|---|
| `default` | happy path: createVibeAgent -> createSession(cwd) -> runTask -> end_turn; structured result status completed | FAKE_AGENT_LOG has initialize, session/new (cwd = validated session dir), session/prompt, session/close; result.content has status/cwd/finalText; subprocess reaped |
| `stream` | progress throttling + result assembly: thought chunks, 5 text deltas, tool_call (edit) + tool_call_update with diff content, plan, final chunk | progress stub called with bounded count under burst (throttle), filesChanged.verified contains the diff path, diffs carried into result, status completed |
| `permission` | permission bridge: session/request_permission (options allow_once/allow_always/reject_once, kind execute) -> ctx.permission.assert -> allow maps to allow_once option id only | assert stub called with save: [], source {type:"tool", messageID, id}, action "shell", resources [command]; on allow, FAKE_AGENT_EVENTS permission_outcome = selected allow_once, stopReason end_turn; on assert reject, outcome cancelled, stopReason refusal |
| `cancel` | AbortSignal propagation: context.signal abort -> core cancel() -> session/cancel notification, 5 s settle, stopReason cancelled | FAKE_AGENT_LOG contains session/cancel; cancel_observed event; result status cancelled with partial info; dispose in finally, no orphan |
| `crash` | unexpected termination mid-turn (process.exit(1) after one chunk) | runTask rejects connection-lost; result status failed with partial text; dispose reaps (pid gone); no orphan |
| `error` (+ `--error-code`, incl. -32603) | prompt error path | runTask rejects with the JSON-RPC error; status failed; partial info retained |
| `unknown-update` | unknown session/update tag + unknown notification method x/fake_unknown | connection survives; '*' fallback answers -32601 to unknown reverse requests; result completed |
| `fs` | ACP fs reverse requests inside cwd | fs_read_ok/fs_write_ok events; out.txt written inside temp cwd only |
| `fs-escape` (+ FAKE_AGENT_FS_PATHS) | RootSet jail: /etc/passwd, ../escape.txt, symlink escape all denied | fs_escape_denied count = all paths; final text "denied: n/n" |
| `terminal` | terminal create/output/wait_for_exit/release + kill lifecycle | terminal_created/output/exit/killed events; jail still applies to terminal cwd |
| `no-caps` | capability ledger: loadSession false; session/close still resolves | close() gated, teardown works |
| `forget-session` (modifier) | close idempotency vs -32602 SessionNotFoundError | dispose() does not fail on close error |
| `auth-required` (modifier) | auth failure: session/new -32000 "Missing API key" | createSession rejects; failure matrix row |
| `log-requests` (modifier) | full wire log without FAKE_AGENT_LOG | used by --check-style assertions |

NEW scenarios to add to tests/fake-agent/fake-agent.mjs (W6 owns the file).
Wire-level spec, precise enough to implement:

1. `conn-loss` (connection loss mid-turn). Prompt scenario: send 2 text chunks
   (100 ms apart), record event `conn_loss_simulated`, then drop the transport
   mid-prompt WITHOUT responding: destroy stdout and `process.exit(0)`
   (distinct from `crash` which exits 1 after one chunk; exit 0 = clean EOF,
   the client must see onDisconnect/ConnectionClosed with a pending prompt).
   Expected client behavior: pending session/prompt rejects with the
   connection-closed error, PermissionManager.cancelAllPending("connection-lost"),
   runTask rejects, plugin result status failed with the 2 retained chunks as
   partial info, finally dispose() reaps, no orphan.
2. `late-updates` (modifier on `cancel`; d18b70b turn-closed regression).
   Extend runCancel: when session/cancel is observed (session.cancelled), send
   2 MORE session/update notifications (text chunks "late 1", "late 2") after
   the cancel, THEN resolve the prompt with stopReason "cancelled".
   Expected: client turn-closed gate (src/state/store.ts:87,127,140,190-199)
   drops the late updates; result tail contains only pre-cancel chunks; no
   reopened turn; dispose clean.
3. `perm-during-cancel` (modifier on `permission`). runPermission sends
   session/request_permission (kind execute), then polls session.cancelled up
   to ~2 s; on cancel the client must answer the pending request immediately
   (cancelAllPending("session-cancel") -> wire cancelled) and the prompt
   resolves stopReason "refusal". Assert FAKE_AGENT_EVENTS
   permission_outcome = {outcome:"cancelled"} and that session/cancel was
   logged. Expected plugin behavior: assert raced against context.signal ->
   deny; no hang past the 5 s settle.
4. `multi-prompt` (sequential invocations on one session). session/prompt is
   answerable N times: prompt #1 streams "turn one" + end_turn, prompt #2
   streams "turn two" + end_turn (per-session counter). Expected: core
   runTask resolves each turn independently; plugin-level sequential
   invocations use TWO subprocesses (one per invocation), each minting
   sess-fake-1 in its own FAKE_AGENT_LOG -- assert separate logs/pids and
   ordered execution under slot=1.
5. `init-error` (modifier). initialize answers JSON-RPC -32603
   "initialize refused" (or protocolVersion 99) instead of the normal result.
   Expected: createVibeAgent rejects during start() (protocol/capability
   validation), no session/new is sent (assert via FAKE_AGENT_LOG), slot
   released, tool returns failed.

Fixtures that are NOT fake-agent scenarios (client-side fixtures in
opencode-plugin/tests):

- missing executable / discovery failure: temp config dir with no exePath +
  env override PATH=<empty temp dir> (discovery chain config -> PATH -> known
  locations finds nothing) -> createVibeAgent rejects before spawn.
- spawn/startup error: executablePath = process.execPath, args =
  ["<fixture script that process.exit(3) immediately>"] -> spawn ok, startup
  fails (early exit before initialize) -> reject within startupTimeoutMs.

## 3. (b) CRITIC: complete failure matrix -> fixture + expected client behavior

Every row: execute() must return a structured failure (never hang, never
leave an orphan, slot always released in finally):

| # | failure | fixture / scenario | expected client behavior |
|---|---|---|---|
| F1 | missing executable, discovery failure (empty PATH) | PATH override to empty temp dir, no config exePath | createVibeAgent rejects with discovery error before spawn; no child; result failed; slot released |
| F2 | spawn/startup error (process exits before initialize) | node fixture exiting 3 | start() rejects within startupTimeoutMs (30 s default); dispose reaps; result failed |
| F3 | ACP initialize error / protocol mismatch | fake-agent `init-error` | reject at initialize/capability validation; FAKE_AGENT_LOG shows initialize only; result failed |
| F4 | auth failure | fake-agent `auth-required` (session/new -32000) | createSession rejects; result failed; no prompt sent |
| F5 | prompt error | fake-agent `error` (+ --error-code -31001/-32603) | runTask rejects with wire error; status failed + partial info |
| F6 | permission rejection | fake-agent `permission` + assert stub rejects (Tool.Error) | ACP answer cancelled (deny); stopReason refusal; result reflects denial; save never persisted |
| F7 | unexpected termination mid-turn | fake-agent `crash` (exit 1) | pending prompt rejects connection-lost; status failed with partial chunks; dispose reaps; no orphan (pid check) |
| F8 | cancellation during execution | fake-agent `cancel` + context.signal abort | session/cancel sent (log), cancelAllPending, 5 s settle, stopReason cancelled, status cancelled, finally dispose |
| F9 | plugin shutdown with in-flight invocation | unit: setup cleanup invoked while execute pending on `cancel`; live: probe cleanup on `opencode service stop` | in-flight finally still runs dispose; registration disposed; reap-only guard removed; no new global handlers; no orphan |
| F10 | two simultaneous calls | concurrency test, slot=1 | second execute waits for the slot; serialized; no shared session/permission/cancel/subprocess state |
| F11 | connection loss mid-turn | fake-agent `conn-loss` (NEW) | as F7 but exit 0 EOF path; cancelAllPending("connection-lost") |
| F12 | late notifications after cancel | fake-agent `cancel` + `late-updates` (NEW) | turn-closed gate drops late updates (d18b70b regression) |
| F13 | permission pending during cancel | fake-agent `permission` + `perm-during-cancel` (NEW) | pending request answered cancelled immediately; no hang past settle |
| F14 | multiple sequential invocations | fake-agent `multi-prompt` (NEW) or two sequential `default` processes | each invocation independent graph; ordered under slot; results independent |
| F15 | execution timeout | plugin option executionTimeoutMs set low (e.g. 1 s) against `cancel` scenario (5 s stream) | timer fires (cleared while permission pending), cancel path, status cancelled/failed, dispose |
| F16 | permission timeout | `permission` scenario + permissionTimeoutMs low + assert stub that never settles | deny (cancelled) after permissionTimeoutMs (default 300 s); execution clock not consumed (security-permissions.md section 9) |

## 4. (c) Headless, non-billable plugin-loading verification (exact commands)

All under /tmp/opencode only, full env isolation, project-local config only
(NEVER the user's global config; `plugin add/remove` write the global config
and are forbidden in tests):

```sh
T=/tmp/opencode/loadtest
rm -rf $T
mkdir -p $T/proj/.opencode/plugins $T/cfg $T/data $T/cache $T/state
export OPENCODE_CONFIG_DIR=$T/cfg
export OPENCODE_DB=$T/opencode.db          # file path, not a dir (w1 gap)
export XDG_DATA_HOME=$T/data XDG_CACHE_HOME=$T/cache XDG_STATE_HOME=$T/state
export PATH=/home/user/.opencode/bin:$PATH
OC=/home/user/.opencode/bin/opencode

# 1. project config in the THROWAWAY project only:
#    $T/proj/opencode.json = { "plugins": [ { "package": "<abs path to repo>/opencode-plugin", "options": { "concurrency": 1 } } ] }
#    (object form proven live in w1; absolute dir; options land in ctx.options verbatim)

cd $T/proj
$OC --version                       # opencode v2.4.1
$OC debug paths                     # prove config/db redirected to $T
$OC plugin list                     # expect a row: <plugin id>  local  <abs path>  (proven format in w1)
$OC debug config                    # shows the project opencode.json plugins entry parsed
$OC --standalone api get /api/plugin    # plugin state per location (no billable call)
$OC --standalone api get /openapi.json | grep -c '/api/tool'   # expect 0: no tool route in 2.4.1

# 2. tool-id assertion (the ONLY proof of the exact effective id, since there
#    is no /api/tool route): a probe plugin in the same throwaway project that
#    logs ctx.tool.list() ids to $T/probe-log.jsonl on setup:
#    $T/proj/.opencode/plugins/probe/index.js -> Plugin.define({ id:"probe", async setup(ctx){ ... await ctx.tool.list() ... appendFileSync(log, JSON.stringify({ev:"tools", ids})) } })
#    run: $OC --standalone plugin list   (boots the server, runs setup, exits)
#    assert: probe-log ids includes exactly "delegate_to_mistral_vibe"
#    and does NOT include any namespaced variant (e.g. "x_delegate_to_mistral_vibe").
#    (namespace-less editor.add({name:"delegate_to_mistral_vibe"}) yields exactly
#    that id -- proven live in w1 probe-log {"ev":"tools","ids":["delegate_to_mistral_vibe"]})

# 3. user config untouched: md5sum /home/user/.config/opencode/opencode.json
#    before and after (w1 recorded md5 1c527676f225ce457c3b101a764d4b49, mtime 2026-11-10).
```

Rules: never `opencode run <dir> --prompt ...` (billable); never `plugin
add/check/update/remove` (global config writes); server control only via
`opencode service start|status|stop` or `--standalone` (dies with the
command); HTTP API via `opencode api` only (raw curl gets 401). The automated
W6 test wraps exactly this sequence in a vitest case (temp dir under
/tmp/opencode, 30 s timeout may need a longer per-test timeout override for
server boot -- set testTimeout locally in the file, still bounded), asserting
(1) `plugin list` shows the plugin as local, (2) probe log contains the exact
id, (3) no namespaced variant, (4) global config md5 unchanged.

## 5. (d) Unit-test strategy with a mocked tool execute context

Location: opencode-plugin/tests/unit/*.test.ts (own vitest, 30 s, temp dirs).
Mock shape (matches @opencode/plugin@2.4.1 typings, opencode-plugin-api.md (c)-(f)):

```ts
const abort = new AbortController();
const progress = vi.fn(async (_u: Record<string, unknown>) => {});
const context = { sessionID: "ses_test", agent: "build", messageID: "msg_1",
                  id: "call_1", signal: abort.signal, progress, codemode: false };
const ctx = {
  options: { concurrency: 1 },
  location: { directory: "/plugin/install/dir" },        // must NEVER be used as cwd
  session: { get: vi.fn(async () => ({ location: { directory: tmpProject } })) },
  permission: { assert: vi.fn(), reply: vi.fn(), list: vi.fn(), get: vi.fn() },
  tool: { transform: capture editor.add tool, list: vi.fn() },
  // ...other domains unused
};
```

The plugin's execute path is made testable by injecting the facade factory
(`createVibeAgent`) -- either a parameter on the internal setup or vi.mock of
the root package's `./vibe` export. Test cases:

- cwd resolution: session.get -> location.directory; rejects missing dir,
  non-directory, non-absolute, symlink escaping the workspace (temp dir +
  symlink fixture); NEVER falls back to ctx.location.directory (assert the
  plugin dir path is never passed to createVibeAgent/session.new).
- permission bridge rows (mapping table from security-permissions.md
  section 2): kind read -> action "read"; edit/write/delete/move -> "edit";
  execute -> "shell"; unknown -> deny WITHOUT calling assert; every assert
  carries save: [], source {type:"tool", messageID: context.messageID,
  id: context.id}, sessionID/agent, metadata {requestId, toolCallId, tool,
  title, kind, dangerous}; allow -> allow_once option id chosen dynamically
  from the request options (never allow_always/session/permanent); assert
  reject/timeout/abort -> deny -> wire cancelled; missing one-time option ->
  deny.
- progress: burst of N stream events -> progress call count bounded by
  throttle (first/last always emitted); only {status} keys sent.
- cancellation: aborting context.signal -> agent.cancel called, pending
  assert raced to deny, result status cancelled, finally dispose called
  exactly once (idempotent).
- result schema: completed/cancelled/failed; filesChanged split
  reported vs verified; diffs from tool_call_update diff content; success
  never inferred from exit code 0 alone.
- slot: failed createVibeAgent (critic finding) releases the semaphore --
  first execute rejects at createVibeAgent, second execute proceeds
  (assert ordering via mock call sequence).
- global handlers: setup registers reap-only guard once; cleanup removes it;
  grep-style assertion in a test that plugin sources contain no
  `process.on(` outside the single guard call site and no `process.exitCode`
  assignment (core-extraction.md section 5).

## 6. (e) Concurrency / isolation test design

opencode-plugin/tests/integration/concurrency.test.ts, real execute path,
fake-agent as the subprocess (executablePath = process.execPath, args =
[fakeAgentPath, "--scenario", "default"], per-invocation FAKE_AGENT_LOG in
separate temp files):

- T1 serialize at slot=1 (options {concurrency: 1}): fire execute A and B
  concurrently; assert via the two FAKE_AGENT_LOGs + captured createVibeAgent
  order that B's spawn starts only after A's dispose completed; assert two
  distinct child pids and each log mints its own sess-fake-1; results are
  independent (each contains its own final text).
- T2 no cross-talk: with slot=1, abort A's signal -- B is unaffected (its own
  session/cancel never sent; its log has no session/cancel); pending
  permission of A answered cancelled without touching B (use `permission`
  scenario for A's process, `default` for B's).
- T3 slot release on failed createVibeAgent (critic): A runs with
  executablePath pointing at a nonexistent path (F1 fixture) -> execute A
  returns failed; assert B (valid fake-agent) still runs to completion
  afterwards -- proves the finally releases the slot even when
  createVibeAgent itself throws (acquire in try, release in finally around
  the whole body).
- T4 plugin shutdown mid-invocation (F9): with A in flight on `cancel`,
  invoke the setup cleanup; assert A's finally still disposes (child pid
  gone), registration disposed, guard removed.
- Isolation invariant asserted per test: one subprocess + one ACP session
  per invocation (SessionManager one-active-session rule per client), so
  sessions/responses/permissions/cancel/subprocess cannot mix by
  construction; the slot only serializes.

## 7. (f) Non-billable live diagnostics + the single warned manual e2e

Automated, non-billable (never sends a model prompt):

- Root: `npm run diagnostics` = `node dist/cli/main.js --check` against the
  real vibe-acp: discovery + spawn + ACP initialize + capability negotiation
  + shutdown only; assert via FAKE_AGENT_LOG-style capture that no
  session/new/session/prompt is sent (fake-agent README --check note). In the
  plugin suite the equivalent is createVibeAgent + createSession against the
  REAL discovered vibe-acp with an immediate dispose -- wait: createSession
  sends session/new, which vibe-acp answers without model inference
  (non-billable; proven pattern from w1: session.create via API is
  non-billable). Allowed set: discovery, initialize, caps, session/new +
  session/close, shutdown. Forbidden: session/prompt with real vibe-acp.
- Headless OpenCode diagnostics: the section-4 command sequence (plugin list,
  debug config, api get /api/plugin, probe ctx.tool.list(), service stop).

Manual, warned, never in CI: ONE live e2e -- invoke
`delegate_to_mistral_vibe` once in the throwaway /tmp/opencode project against
the real vibe-acp with a trivial task. This is billable model inference; it
must be run manually by the user, labelled in docs/opencode-plugin.md as
"manual verification step, consumes model quota", and never referenced from
any automated test or script.

## 8. (h) Cancellation matrix

| case | driver | expected behavior | assertions |
|---|---|---|---|
| normal completion | `default`/`stream` | runTask resolves end_turn; status completed; finally dispose | log sequence; result fields |
| cancel mid-stream | `cancel` + signal abort | session/cancel sent; cancelAllPending; 5 s settle; stopReason cancelled; status cancelled + partial | session_cancel + cancel_observed events; log has session/cancel |
| late notifications after cancel | `cancel` + `late-updates` (NEW) | turn-closed gate drops late updates; tail not reopened (d18b70b) | result contains only pre-cancel chunks |
| pending permission at cancel | `permission` + `perm-during-cancel` (NEW) | pending request answered cancelled immediately; prompt refusal; no hang | permission_outcome cancelled; within settle bound |
| connection loss mid-turn | `conn-loss` (NEW) | prompt rejects connection-lost; cancelAllPending("connection-lost"); status failed + partial; reap | no orphan pid |
| crash mid-turn | `crash` | same as conn-loss via exit 1 | same |
| plugin shutdown mid-turn | setup cleanup during `cancel` in flight | in-flight finally disposes; guards removed | pid gone; cleanup logged |
| execution timeout | low executionTimeoutMs vs `cancel` | timer (cleared during permission pending) fires -> cancel path -> status cancelled/failed | bounded wall time |
| permission timeout | low permissionTimeoutMs, never-settling assert | deny after permission timeout; execution clock untouched | outcome cancelled; timing split per security-permissions.md section 9 |

## 9. Acceptance-criteria mapping (criteria (8)-(16) + critic matrix)

Assumption recorded in section 0: plan.yaml rev 1 has per-task criteria; the
numbered plan-level list (19 per w8) lives with the orchestrator. Mapping of
the testing-relevant slice, by the criterion statements present in plan.yaml:

| criterion (theme) | satisfied by |
|---|---|
| (8) headless non-billable proof that installed OpenCode loads the plugin and registers exactly delegate_to_mistral_vibe | section 4 command sequence + W6 loading test (plugin list + probe ctx.tool.list(), no /api/tool in 2.4.1) |
| (9) fake-agent integration covers stream/permission/cancel/crash/unknown-update/fs-escape/terminal with structured results and no orphans | section 2 mapping table + W6 plugin integration suite |
| (10) new scenarios: connection loss, late notifications after cancel (d18b70b), permission during cancel, sequential invocations | section 2 NEW scenarios 1-4 with wire specs |
| (11) complete critic failure matrix F1-F16 with concrete fixtures | section 3 table |
| (12) unit strategy with mocked execute context (signal, progress, permission.assert stub, session.get stub) | section 5 mock shape + case list |
| (13) concurrency/isolation incl. slot=1 serialization and slot release on failed createVibeAgent | section 6 T1-T4 |
| (14) cancellation matrix (normal/cancel/late/pending-permission/conn-loss/shutdown) | section 8 table |
| (15) no billable vibe-acp call anywhere; live e2e manual + warned | section 7; grep-assertable rule: no test invokes session/prompt against real vibe-acp |
| (16) test placement: opencode-plugin/tests own vitest 30 s, temp dirs, root tests/ audit-clean, fake-agent reuse without breaking root audit | section 1 |

Gates that must stay green (verified, not modified, by this task): npm run
build/typecheck/lint/unit/integration/audit:mandate at root; plugin package
gates at W6. No file outside docs/plan/20261124-opencode-vibe-plugin/ was
modified; the user's OpenCode config was not touched (no commands were run
against it in this research task).

## 10. Gaps / notes for W2

- The 30 s vitest timeout may be tight for the live OpenCode server boot in
  the loading test; W6 may set a per-file testTimeout (e.g. 60-120 s) in
  opencode-plugin/tests, still bounded; everything else stays at 30 s.
- Root `eslint .` will lint opencode-plugin/ once it exists (ignores are only
  dist/node_modules/coverage, eslint.config.mjs:109); decide at W2 whether the
  plugin obeys root mandate rules directly (preferred: same prohibitions) or
  W4 adds an ignore entry.
- `conn-loss` via process.exit(0) exercises the EOF path; a true mid-write
  transport drop (SIGKILL of the child) is additionally covered by the
  client-runner SIGKILL pattern (tests/integration/helpers/client-runner.mjs)
  reused in the plugin crash/shutdown tests.
- Exact runtime keys of the execute context without a billable model call are
  unobservable (opencode-plugin-api.md gaps); unit tests use the 2.4.1 typings
  (sessionID, agent, messageID, id, signal, progress, codemode?) as
  authoritative.
