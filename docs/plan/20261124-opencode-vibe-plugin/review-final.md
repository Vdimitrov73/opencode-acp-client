# W8 final review: 20261124-opencode-vibe-plugin (whole change, HEAD dfd9316)

Reviewer: gem-reviewer (independent; w8-final-review). Review mode: critic, scope: full.
Subject: whole change since reference commit 971ba45 (plan commits 933c601 w3,
89ed543 w4, 7b59e0b w5, ad39815 w6, dfd9316 w7, on top of aecb2c5) plus the
untracked plan dir. This file is the only file written by this task.
All gates below were run serially by this review on 2026-11-24; logs under
/tmp/opencode/review-gates/.

## 1. Gate outputs (serial, true exit codes)

Root (repo root):
- npm run build: EXIT 0
- npm run typecheck: EXIT 0
- npm run lint: EXIT 0 (eslint . lints opencode-plugin/** too; no violations)
- npm run unit: EXIT 0 - Test Files 18 passed (18), Tests 254 passed (254)
- npm run integration: EXIT 0 - Test Files 6 passed (6), Tests 43 passed (43)
- npm run audit:mandate: EXIT 0 - "mandate audit clean: 101 file(s), 768658 bytes
  scanned; dependency allowlist, ESM, engines.node >= 20 and package-lock.json
  verified"

Plugin (opencode-plugin/):
- npm run build: EXIT 0 (tsc -p tsconfig.json, emits dist/)
- npm run typecheck: EXIT 0
- npm test (pretest build + vitest run): EXIT 0 - Test Files 10 passed (10),
  Tests 94 passed (94), Duration ~127 s. Includes tests/integration/loading.test.ts
  against the real installed opencode v2.4.1 (both tests passed; the live test
  "registers exactly delegate_to_mistral_vibe" ran 5.3 s against a private
  `opencode serve` in /tmp/opencode with full env isolation).

Headless loading verification, run twice by this review:
- loading.test.ts (above, live, non-billable).
- `bash docs/opencode-plugin-verify.sh` in isolation: EXIT 0, output:
  "OK: project config parses the plugins entry", "OK: server answers
  /api/plugin for the throwaway project", "OK: ctx.tool.list() registers exactly
  delegate_to_mistral_vibe", "OK: plugin list reports no plugins (known 2.4.1
  misreport for project configs)", "OK: /openapi.json exposes no /api/tool route",
  "OK: global config unchanged (1c527676f225ce457c3b101a764d4b49)", "PASS: plugin
  loaded, tool id exact, no billable prompt sent".
- Direct check: md5sum /home/vlad/.config/opencode/opencode.json =
  1c527676f225ce457c3b101a764d4b49 (matches the locked value; user config untouched).

## 2. Grep assertions (opencode-plugin/**, node_modules excluded)

- `process.on(` in opencode-plugin/src: NO matches (exit 1). The single global
  handler is the `installReapOnlyGuard(...)` call at opencode-plugin/src/index.ts:69;
  the `process.on("exit")` listener itself lives in the core
  (src/process/manager.ts, reapOnly branch). tests/unit/index.test.ts:104-110
  source-scans the plugin and asserts no `process.on(` call site and no
  `process.exitCode =` write.
- `process.exitCode` in opencode-plugin/src and tests: NO matches (only
  node_modules type/vendor hits).
- SIGINT/SIGTERM/SIGHUP in plugin src/tests: only comments and
  `server.kill("SIGTERM")` on the throwaway opencode child in loading.test.ts:235
  (killing a test child, not registering a handler).
- `.listen(`/`node:net`/`node:http`/`node:child_process`/`exec*`/`spawn(` in
  opencode-plugin/src: NO matches. The plugin never spawns or listens itself; all
  subprocess work goes through the facade (spawn arg array, shell:false in core).
- `@mistralai`/`MISTRAL_API_KEY`/keyring/keytar/libsecret/secret-tool/`~/.vibe`
  reads in plugin src/tests/package.json: NO matches (two hits are the substring
  "meta.vibeVersion" in result.ts, a false positive).
- Hardcoded `/home/vlad/.local/bin/vibe-acp` (or any vibe-acp path) in src/ or
  opencode-plugin/: NO matches. Discovery stays in the core chain
  (config exePath -> PATH -> homedir-based known locations). The only /home/vlad
  literals in the plugin are test-only pointers to the installed opencode binary
  and the global config (for the md5 assertion) in loading.test.ts:39-40,59.
- No second ACP transport in the plugin: no ndJsonStream/StdioClientTransport/
  WebSocket/fetch in opencode-plugin/src or tests; the sole transport is the core
  facade's `acp.ndJsonStream` over the one child's stdio.
- No TUI launch from the plugin: plugin src imports only node:fs/promises,
  node:path, @opencode/plugin(+/promise/tool), opencode-acp-client/vibe and local
  files; no ink/react/tui/cli imports anywhere in opencode-plugin/src.
- tests/unit/vibe-imports.test.ts exists and covers BOTH src/tui and src/cli
  (BFS over static+dynamic imports from src/vibe/index.ts, lines 103-113) with a
  negative control on src/app.ts (lines 166-181) proving the walker is non-vacuous.
- git ownership: `git diff 933c601~1..HEAD --name-only | grep docs/review|docs/plan`
  = 0 hits (plan commits touch nothing under docs/review/** or docs/plan/**;
  the docs/review edits visible in 971ba45..HEAD come from aecb2c5, before w3).
- SECURITY.md across the plan commits: 41 added lines, 0 removed (append-only
  plugin section, lines 203-245); verified via git diff aecb2c5..HEAD.
- No `opencode run` / model prompt anywhere in plugin tests or the verify script;
  the only live e2e is the manual, warned procedure in docs/opencode-plugin.md
  section "Manual live end-to-end test", never referenced from tests.

## 3. Criterion-by-criterion verdicts (19 DoD items, plan.yaml rev 2 lines 24-42)

| # | Verdict | Evidence |
|---|---------|----------|
| 1 | PASS | loading.test.ts live test + verify script (this review, both PASS): probe ctx.tool.list() on real opencode v2.4.1 contains exactly ["delegate_to_mistral_vibe"], no namespaced variant; no /api/tool route asserted 0; non-billable (no opencode run) |
| 2 | PASS | opencode-plugin/package.json pins "@opencode/plugin": "2.4.1" exact + "opencode-acp-client": "file:.."; own tsconfig.json, vitest.config.ts, committed package-lock.json; plugin build EXIT 0 to dist/; root package.json diff adds only exports["./vibe"], no new deps; root audit:mandate EXIT 0 (SCAN_DIRS unchanged, opencode-plugin outside) |
| 3 | PASS | src/vibe/index.ts createVibeAgent(VibeCoreOptions): Promise<VibeAgent> composes core modules as-is (no fork); src/app.ts rewired to the facade with AppRuntime shape unchanged (app.ts:220-244 getters); cli/main.ts keeps installExitGuards; root integration 43/43 incl. unmodified cli/e2e tests |
| 4 | PASS | tests/unit/vibe-imports.test.ts BFS covers src/tui AND src/cli with negative control; green in unit run (254/254) |
| 5 | PASS | package.json exports {"./vibe": "./dist/vibe/index.js"} (git diff shows only this hunk); vibe-imports.test.ts:132-138 asserts it; no new root dependencies; audit:mandate green |
| 6 | PASS | execute.ts:113 acquire immediately before try (:162), createVibeAgent inside try (:164), finally dispose+untrack+release (:202-208); default concurrency 1 (index.ts:25,72); T3 concurrency.test.ts:204-238 passed; unit execute.test.ts:444 "releases the slot when createVibeAgent itself throws" passed |
| 7 | PASS (note) | cwd.ts:46 uses only ctx.session.get({sessionID}).location.directory; the only ".location.directory" in plugin src is session.location.directory (grep above); validated non-empty/NUL-free/absolute/isDirectory (:81-106), realpath'd, containment-checked lexically and post-realpath (:64-77), symlink escape rejected; ctx.location.directory never used; fail-closed Tool.Error. Note: containment uses a local isInside replicating path-guard's rule because the facade does not export buildRootSet; the core AcpClient still builds the real RootSet from projectDir for all fs/*/terminal/* requests (client.ts:250-260,334-350) |
| 8 | PASS | loading.test.ts (2 tests, 27.5 s, passed this review) wraps the headless sequence with env isolation in /tmp/opencode: version v2.4.1, debug paths/config, /api/plugin, /openapi.json no /api/tool, probe exact id, global config md5 before==after |
| 9 | PASS (note) | fake-agent.test.ts covers stream, permission (allow/deny/no-once), cancel, crash, unknown-update, fs-escape, conn-loss, late-updates, perm-during-cancel, init-error, auth-required, prompt error, multi-prompt, F1, F2, F15, F16 with structured results and expectReaped pid assertions. Note: the `terminal` scenario is exercised at core level only (root tests/integration/acp.test.ts, 43/43 green); the plugin-level jail wiring is proven by fs-escape (2/2 denied through the same AcpClient/RootSet construction) and the plugin adds no terminal logic |
| 10 | PASS | tests/fake-agent/fake-agent.mjs implements conn-loss (:570), late-updates, perm-during-cancel, multi-prompt, init-error (README.md:39-47 table updated); driven end-to-end by plugin fake-agent.test.ts (F11/F12/F13/F14/F3 tests) |
| 11 | PASS | F1-F16 each mapped to a fixture/test: F1 F2 fake-agent.test.ts:445-472, F3 init-error :291, F4 auth-required :302, F5 prompt error :315, F6 permission+deny :153, F7 crash :281, F8 cancel :193, F9 T4 concurrency.test.ts:239, F10 T1 concurrency.test.ts:122, F11 conn-loss :269, F12 late-updates :217, F13 perm-during-cancel :243, F14 multi-prompt :349, F15 execution timeout :373, F16 permission timeout :390 |
| 12 | PASS | opencode-plugin/tests/unit/* (54 tests): cwd.test.ts (7), execute.test.ts (11, incl. slot release :444 and throwing-dispose :473), permission-bridge.test.ts (12, every mapping row + save:[]/source/metadata + fail-closed unknown + missing one-time option), progress.test.ts (4, throttle + {status}-only), result.test.ts (12, schema/reported-vs-verified/no-exit-0), semaphore.test.ts (3), index.test.ts (5, incl. grep-style guard assertions) |
| 13 | PASS | concurrency.test.ts T1-T4 all passed: slot=1 serialization with distinct pids/logs (:123), no cross-talk on abort (:161), T3 failed createVibeAgent releases slot (:205), T4 setup cleanup mid-invocation still disposes (:240) |
| 14 | PASS | cancellation matrix covered: normal (default/stream), cancel mid-stream (:193), late notifications (:217), pending permission at cancel (:243), connection loss (:269), crash (:281), plugin shutdown (T4), execution timeout F15 (:373), permission timeout F16 (:390); all passed |
| 15 | PASS | grep: no `opencode run` in tests/scripts; loading suite never sends a model prompt; the single live e2e is manual+warned in docs/opencode-plugin.md and referenced by no automated test |
| 16 | PASS | opencode-plugin/tests with own vitest.config.ts (include tests/**, testTimeout/hookTimeout 30_000, passWithNoTests, fileParallelism false, facade aliased to live root sources); temp dirs under /tmp/opencode; root tests/ audit-clean (audit:mandate EXIT 0); fake-agent reused read-only via spawn of ../../tests/fake-agent/fake-agent.mjs |
| 17 | PASS | permission-bridge.ts mapping :98-117 (read->read, edit/write/delete/move->edit, execute->shell, unknown->null deny WITHOUT assert :171); toAssertInput :127-155 carries save:[], source {type:"tool",messageID,id}, sessionID/agent, metadata {requestId,acpSessionId,toolCallId,tool,title,kind,dangerous}; facade answerPermission (src/vibe/index.ts:254-284) picks pickAutoAllowOption only on allow_once (never allow_always/session/permanent, no hardcoded ids), else "cancelled"; settle() :183-229 races assert vs 300_000 ms unref'd timer (timers.ts:21 unref) vs signal, all -> DENY; execute.ts:131-160 pauses the execution budget while an assert is pending, so the 300 s permission wait never counts against the 600 s cap; covered by permission-bridge.test.ts + fake-agent permission tests incl. permission-no-once :173 |
| 18 | PASS | F2 restated and extended, never weakened: SECURITY.md append-only section (lines 211-217) + docs/plugin-security.md section 1 (explicit "never claims otherwise"); child env = core buildChildEnv allowlist only (facade passes options.env ?? {}, plugin passes none); greps: no credential/keyring/~/.vibe reads, no network/listen/exec*, no @mistralai/MISTRAL_API_KEY; untrusted output capped+ANSI-stripped (result.ts sanitize :433-437, caps :22-31, report cap 24_000; progress oneLine :201-216 cap 120); filesChanged split reported-vs-verified (result.ts:9-14 + formatResult); success never from exit code 0 (status from prompt result/signal/timer, execute.ts:18-19 comment + formatResult); plugin passes root eslint mandate rules (lint EXIT 0 with opencode-plugin/** present) |
| 19 | PASS | result.ts formatResult/formatFailure return {content, metadata:{status,...}} with status completed/cancelled/failed plus cwd, summary, filesChanged (reported vs verified), diffs, tests (unverified), issues, finalText (labelled untrusted); finally-only cleanup: disposeAgent idempotent + guarded (:340-347), untrack, release (:202-208); no orphans (expectReaped pid assertions in every integration test; vibe.test.ts:116,229 facade liveCount 0); docs/opencode-plugin.md has backup/preserve-existing-keys/verify/remove install steps and states the USER executes the install; this review-final.md records the per-item verdicts |

## 4. Hard-constraint checks (from the w8 handoff)

All PASS: no second ACP transport; no TUI launch from plugin; no Mistral
API/credential handling; no hardcoded vibe-acp path; exact tool id
delegate_to_mistral_vibe loaded by real opencode v2.4.1 (live, twice);
cwd from ctx.session.get only, never ctx.location.directory, with containment;
allow_once-only bridge with save:[] and fail-closed unknown kinds; d18b70b
turn-closed gate preserved (src/state/store.ts untouched by plan commits,
:88,127,140,190-199; late-updates regression test green); cancellation via
context.signal with finally-only per-invocation cleanup; reapOnly guard only in
the plugin (no signal handlers, no process.exitCode); import-graph test covers
tui+cli; concurrency slot default 1 with release on failure (T3); no orphan
processes; F2 documented and never contradicted; no billable inference in tests;
user OpenCode config untouched (md5 1c527676f225ce457c3b101a764d4b49, checked
directly and asserted by the loading suite); root + plugin gates green; docs
accurate (docs/opencode-plugin.md, docs/plugin-security.md read against the
implementation; line references check out).

## 5. Accumulated deviations: adjudication

| deviation | adjudication |
|-----------|--------------|
| w3 ComposeAppDeps.processManager retained-but-unconsulted | WAIVABLE: documented source-compat only (app.ts:80-84 comment); AppRuntime.processManager now comes from the facade (app.ts:230-232); AppRuntime shape unchanged; root integration 43/43 |
| w3 e2e liveCount assertions vacuous (harness manager no longer owns the child) | WAIVABLE: orphan-freedom still proven by isAlive(pid)==false in e2e stopAndAssertClean (e2e.test.ts:238) and by facade-level liveCount==0 in tests/integration/vibe.test.ts:116,229; test-hygiene note only |
| w3 store/permissions getters throw pre-start | WAIVABLE: fail-closed "app has not started" (requireAgent), same semantics as the previous null-throw |
| w4 semaphore release-closure shape (acquire resolves release()) | WAIVABLE: equivalent to slot.release(); idempotent; called in finally (execute.ts:207) |
| w4 reap adapter cast (facade lacks ProcessManager ctor export) | WAIVABLE: guard only calls killAllSync; typed via Parameters<typeof installReapOnlyGuard>[0] (index.ts:32,54-62) |
| w4 @types/node devDependency in plugin | WAIVABLE: plugin-local devDep for its own tsconfig/tests; root allowlist governs root deps only; audit:mandate green; no runtime dep |
| w4 dispose-before-release in finally | WAIVABLE (correct per locked decision): "the slot must never depend on dispose" (execute.ts:336-339); unit test :473 proves a throwing dispose still releases |
| w5 execution cap armed at prompt start only | INFORMATIONAL: matches docs (armed for the prompt turn; spawn/init bounded by core 30 s/120 s timeouts); DoD only requires the permission wait excluded from the 600 s budget, which pause/resume provides |
| w5 resources=title fallback | WAIVABLE: ACP request carries no structured path; title/tool name passed as data, never parsed; documented plugin-security.md section 2 |
| w5 src/timers.ts added | INFORMATIONAL: injectable unref'd timer seam (timers.ts:21) |
| w5 createProgressReporter shape | INFORMATIONAL: sends {status} only, throttled 150 ms, first/last forced, 120-char cap |
| w5 facade does not export classifyOption | WAIVABLE: facade's pickAutoAllowOption is the locked reverse mapping (src/vibe/index.ts:270-274); end-to-end covered by permission-no-once test (fake-agent.test.ts:173) |
| w6 vitest.config/package.json outside tests/** | WAIVABLE: they live in the plugin's own package (by design, outside root SCAN_DIRS); root tests/ stays audit-clean |
| w6 F1 explicit-path fixture | WAIVABLE: T3 + unit :444 cover slot release on failed createVibeAgent |
| w6 serve --port instead of --standalone; plugin list misreport | WAIVABLE: observed 2.4.1 behaviors (standalone self-SIGTERMs ~0.1 s; plugin list misreports project-config local dirs), documented in loading.test.ts:11-20, verify script header, and docs/opencode-plugin.md troubleshooting |
| w6 T4 PATH shim | INFORMATIONAL |
| w6 d18b70b gate is store-level only; facade onEvent still forwards post-cancel updates to the run log | WAIVABLE: the gate itself is preserved (store untouched, late-updates test proves the turn stays closed and status comes from the prompt result/abort); trailing text in the report is documented honestly in docs/opencode-plugin.md Known limitations |
| /mnt/c watcher latency 5-10 s | INFORMATIONAL: documented in docs/opencode-plugin.md troubleshooting |
| DoD(9) terminal scenario not re-run at plugin level | WAIVABLE: core TerminalHost+RootSet code is unchanged by the plan and covered by root integration (acp.test.ts, 43/43); plugin-level jail wiring proven by fs-escape 2/2 denied through the same AcpClient; the plugin adds no terminal-specific logic. Recorded as a minor coverage note, not a blocker |

## 6. Blocking findings

None.

## 7. Critic verdict

proceed. All 19 DoD items PASS with evidence; all gates green serially (root
build/typecheck/lint/unit 254/integration 43/audit:mandate; plugin
build/typecheck/94 tests incl. the live loading proof; verify script PASS);
all hard constraints hold; every accumulated deviation is waivable with a
recorded justification or informational. W9 (remediation) can be marked
completed with zero changes.

Challenges considered and dismissed:
- "Semaphore could still leak": refuted by execute.ts:113/162/202-208 shape and
  T3 + unit :444/:473 tests.
- "Fail-open permission path via free-form action": refuted by plugin-side
  deny-without-assert on unknown kinds (permission-bridge.ts:171) and the
  base-policy-allows-* reasoning in its header; allow_once-only selection is in
  the facade and covered by the no-once e2e test.
- "cwd could fall back to the plugin dir": refuted by cwd.ts fail-closed throw
  and grep (ctx.location never read).
- "Store-level gate only, so late updates reopen the turn": refuted by the
  green late-updates regression test; run-log trailing text is cosmetic and
  documented.
- "SECURITY.md rewritten": refuted by diff (41 additions, 0 deletions).
- "docs/review touched by plan tasks": refuted by git diff over 933c601~1..HEAD.

Decision blockers: none.
