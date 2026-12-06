# W10 final review: 20261125-vibe-live-activity (whole change, HEAD e4ecea0)

Reviewer: gem-reviewer (independent; w10-final-review). Review mode: critic, scope:
full. Subject: whole change since reference commit dfd9316 (commits 1d5ae71,
716432c, e83341f, b2e2ceb, b199b9c, fee084f, 6e8da54, c697196, e4ecea0) plus the
untracked plan dir. This file is the only file written by this task.
All gates below were run serially by this review on 2026-11-26 (UTC) by one
script (`/tmp/opencode/w10-gates.sh`); per-gate logs under /tmp/opencode/gate-*.log;
grep outputs in /tmp/opencode/w10-greps.log. No billable inference was made
(fake-agent / serve / pty probes only; never `opencode run --prompt`); the verify
script ran with `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true`.

## 1. Gate outputs (serial, true exit codes)

Root (repo root), run in one sequential script:
- npm run build: EXIT 0
- npm run typecheck: EXIT 0
- npm run lint: EXIT 0 (eslint.config.mjs:109 ignores only dist/node_modules/
  coverage, so opencode-plugin/** incl. src/tui/** is linted by root eslint)
- npm run unit: EXIT 0 - Test Files 22 passed (22), Tests 294 passed (294),
  Duration 76.15 s. Includes tests/unit/vibe-imports.test.ts (4), the four new
  vibe-activity-* unit files (15+13+9+3) and all pre-existing files
- npm run integration: EXIT 0 - Test Files 7 passed (7), Tests 48 passed (48),
  Duration 57.44 s. Includes tests/integration/vibe-activity.test.ts (5)
- npm run audit:mandate: EXIT 0 - "mandate audit clean: 107 file(s), 860519 bytes
  scanned; dependency allowlist, ESM, engines.node >= 20 and package-lock.json
  verified"; SCAN_DIRS unchanged at ["src","tests","scripts","bin"]
  (scripts/audit-mandate.mjs:27; scripts/ untouched since dfd9316)

Plugin (opencode-plugin/):
- npm run build: EXIT 0 (tsc -p tsconfig.json emits dist/ incl. dist/tui/index.js)
- npm run typecheck: EXIT 0
- npm test (pretest build + vitest run): EXIT 0 - Test Files 24 passed (24),
  Tests 258 passed (258), Duration 256.70 s, fileParallelism false, 30 s default
  timeouts. Includes against the REAL installed opencode v2.4.1, non-billably:
  - tests/integration/loading-activity.test.ts (2 tests, 96.5 s): dual server+TUI
    load under pty, panel claim, /vibe-activity slash via keymap.commands(), exact
    tool id, RPC handshake from the TUI runtime, data.on bus events, and the
    broken-tui-entry isolation case (WARN stage=read asserted)
  - tests/integration/rpc-serve-activity.test.ts (8 tests, 11.6 s) over a real
    `opencode serve`
  - tests/integration/e2e-activity.test.ts (7 tests, 8.0 s) driving the real
    execute path with the fake-agent `activity` scenario
  - tests/unit/tui/grep.test.ts (9), store (27), publisher (16), sanitize (13),
    rpc (15), session-wiring (9), execute-activity (9), index (12), progress (6),
    tui/client (13), tui/entry (10), tui/panel (14), etc.

Headless loading verification, run twice by this review:
- The w7 loading-activity suite (above, live, green inside plugin npm test).
- `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true bash docs/opencode-plugin-verify.sh`
  in isolation: EXIT 0, output: "OK: project config parses the plugins entry",
  "opencode: opencode v2.4.1", "OK: server answers /api/plugin for the throwaway
  project", "OK: ctx.tool.list() registers exactly delegate_to_mistral_vibe",
  "OK: plugin list reports no plugins (known 2.4.1 misreport for project configs)",
  "OK: /openapi.json exposes no /api/tool route", "OK: global config unchanged
  (7a8b27348638b9421dbc9bb6e0f1707a)", "PASS: plugin loaded, tool id exact, no
  billable prompt sent".
- Direct check: md5sum /home/vlad/.config/opencode/opencode.json =
  7a8b27348638b9421dbc9bb6e0f1707a before AND after every gate and probe (locked
  value; user config untouched). No orphan processes: after all runs,
  `pgrep -af "opencode serve|vibe-acp"` finds nothing.

## 2. Grep assertions (recorded outputs; full log /tmp/opencode/w10-greps.log)

- opencode-plugin/src/tui/**: no import of `opencode-acp-client` (exit 1), no
  child_process/spawn/exec*/node:net/node:http/.listen( (exit 1). Root src/tui/**:
  same forbidden set, no matches (exit 1). The tui/grep.test.ts suite additionally
  enforces: only host-rewritten specifiers (@opencode/plugin/tui, solid-js,
  @opentui/solid(+jsx-runtime), @opentui/core), no fs-write, no storage.store, no
  `.focus(`, no thought-content words - 9/9 green.
- Thought-content names: `agent_thought_chunk` appears in plugin src only as the
  `case` label in progress.ts:123 (the adjudicated neutral mapping; content never
  read) and in root src only in src/state/reducer.ts (pre-existing consumer A view
  model, unchanged per DoD(3)) and src/vibe/activity.ts (the single mapper point).
- No storage.store / writeFile / appendFile / createWriteStream in
  opencode-plugin/src/activity/** or src/tui/** (exit 1). Whole plugin src: the only
  fs import is cwd.ts:15 `node:fs/promises` realpath/stat (pre-existing cwd
  validation, read-only). No transcript/persist writes anywhere in plugin src.
  Root src/vibe/activity.ts and src/vibe/index.ts: no fs imports at all.
- Redaction on every RPC payload path, both layers: layer 1 src/vibe/activity.ts:18,262
  (SecretRedactor + ANSI/OSC/CSI strip + control chars + caps 4000/20000/200/1000/
  100x500, surrogate-safe); layer 2 opencode-plugin/src/activity/sanitize.ts:21-26,73-78
  (same pipeline via facade-exported SecretRedactor/DEFAULT_REDACTION_PATTERNS/REDACTED,
  rebuilt-from-declared-fields so unknown properties drop); facade re-export
  src/vibe/index.ts:70-72. Applied at store append before ring and emit
  (store.ts:210-213).
- Tool id still exactly `delegate_to_mistral_vibe` (opencode-plugin/src/index.ts:32;
  live-proven by verify script and loading-activity.test.ts:247).
- No billable inference in any test: grep for `run --prompt` / `opencode run` over
  tests/, scripts/, opencode-plugin/tests/, docs/opencode-plugin-verify.sh matches
  only comments saying it is never used.
- No MISTRAL_API_KEY/keyring/.vibe reads in plugin src (only the substrings
  "meta.vibeVersion" and the rpc id "opencode-acp-client.vibe-activity" - false
  positives).
- No `process.on(` in opencode-plugin/src (the single reap guard call site is
  installReapOnlyGuard, asserted by tests/unit/index.test.ts).
- Broken-tui-entry isolation test present and green:
  opencode-plugin/tests/integration/loading-activity.test.ts:253-281 (throwaway
  package copy with throwing exports["./tui"]; server entry loads, ctx.tool.list()
  shows exactly delegate_to_mistral_vibe, WARN stage=read + error=BOOM +
  entrypoint logged, healthy probe plugin unaffected, md5 unchanged).
- tests/unit/vibe-imports.test.ts green (4/4 in the root unit run).
- Root package.json / package-lock.json untouched since dfd9316 (not in the diff);
  plugin dependencies unchanged ({"@opencode/plugin":"2.4.1",
  "opencode-acp-client":"file:.."}); only types-only devDependencies added
  (@opentui/core, @opentui/solid, solid-js) per the plan approval record;
  dist/rpc.js has zero runtime imports (grep of emitted js); dist/tui/index.js
  imports only @opencode/plugin/tui + local files.
- git diff dfd9316..HEAD: zero files under docs/review/** and zero committed files
  under docs/plan/** (plan dirs are untracked by design); SECURITY.md diff is
  append-only (56 added lines, 0 removed, new section at the end).
- /vibe untouched: the only slash registered is `vibe-activity`
  (src/tui/index.ts:101).
- Slash/keymap/package layout asserted by grep tests: package.json exports exactly
  {".":"./dist/index.js","./tui":"./dist/tui/index.js"} with no top-level tui/rpc
  fields; tsconfig has jsx react-jsx + jsxImportSource @opentui/solid + include
  src/**/*.tsx + outDir dist.

## 3. Criterion-by-criterion verdicts (20 DoD items, plan.yaml rev 2 lines 30-50)

| # | Verdict | Evidence |
|---|---------|----------|
| 1 | PASS | verify script EXIT 0 this review + loading-activity.test.ts (live 2.4.1, green in plugin npm test): ctx.tool.list() == exactly ["delegate_to_mistral_vibe"], no namespaced variant, no /api/tool route; execute/result/permission-bridge/cwd/semaphore/timers untouched by the diff (only index.ts, execute.ts, progress.ts changed among pre-existing plugin files, all additive except the adjudicated progress.ts thought case); root integration 48/48 green |
| 2 | PASS | package.json exports {".":"./dist/index.js","./tui":"./dist/tui/index.js"}, no tui/rpc fields; tsconfig jsx react-jsx/@opentui/solid; dist/tui/index.js emitted; loading-activity.test.ts:198 green (pty boot, panel-open, pty text contains "Vibe activity"/"No Vibe invocation yet."/"/vibe-activity"); broken-tui-entry isolation green (loading-activity.test.ts:253) |
| 3 | PASS | src/vibe/activity.ts: 25-type union + TOTAL mapping (switch with compile-time exhaustiveness over all 19 SDK variants); root unit vibe-activity-mapping 15/15, thought 3/3, sanitize 9/9, lifecycle 13/13 green; tests/integration/vibe-activity.test.ts 5/5 green over fake-agent (stream, cancel+late-updates, permission, conn-loss, no-sink); vibe-imports.test.ts 4/4 green (activity.ts imports core/logging/acp/state only); src/vibe/index.ts diff is additive (onActivity, invocationId, redactor re-export, emitter drop flag) - onEvent/consumer A unchanged |
| 4 | PASS | opencode-plugin/src/rpc.ts: id "opencode-acp-client.vibe-activity", 5 methods + event "activity", `as const satisfies Rpc.PortableDefinition` with type-only import; index.ts:137-143 registers once (idempotent) in setup, registration failure caught so the tool survives; events.emit("activity", ...) from the publisher; rpc-serve-activity.test.ts 8/8 green over real serve incl. host-side schema validation; dist/rpc.js zero runtime imports |
| 5 | PASS | tui/client.ts:337-348 subscribes events.on("activity") FIRST, then listInvocations/getSnapshot/getEventsAfter; PANEL_NAME = rpc id claimed on session.panel (tui/index.ts:80-87, render gated on input.name); loading-activity asserts handshake + data.on("rpc.<id>.activity") + panel-open live; getLatestState/handshake served (index.ts:164-197) |
| 6 | PASS | publisher.ts: 75 ms window (inside locked 50-100), adjacent same-invocation deltas merge, final text flushed before terminal (flush on any immediate event); publisher.test.ts 16/16 green; e2e-activity "publishes every mapped variant in order, coalesced, deduped and sanitized" green; final text present in snapshot (e2e) |
| 7 | PASS | plan_updated is a full replacement (activity.ts:480-499, plan_removed -> entries []); markdown plan_update maps to no event (activity.ts:486-491); panel.test.ts "updates the plan in place instead of appending duplicates" green; e2e asserts the two plan events and no markdown event |
| 8 | PASS | tool_started/tool_updated(+path/diff)/tool_completed/tool_failed with title/kind/status (activity.ts:454-631); diff capped oldText+newText <= 20000 combined at both layers, surrogate-safe; panel renders capped collapsible diffs (panel.test.ts wide/compact tests); e2e asserts diffs present and capped |
| 9 | PASS | permission_requested/approved/rejected/timed_out informational (activity.ts:382-424); permission-bridge.ts untouched (not in diff); publish-activity.test.ts permission test green; panel.test.ts "keeps permissions informational with a waiting indicator" green; SECURITY.md F2 unchanged |
| 10 | PASS | usage_updated buffered last-wins in the window (publisher.ts:82-84,140-151); publisher.test.ts usage tests green; panel.test.ts "renders one deduped usage indicator with the latest values" green |
| 11 | PASS | keymap.layer global command id "opencode-acp-client.vibe-activity.toggle", slash {name:"vibe-activity"}, palette:true, bind options.keybind ?? "ctrl+shift+v" (tui/index.ts:89-108); entry.test.ts 10/10 green (incl. options.keybind, conflict fallback, no-conflict case); loading-activity asserts the command with slash via keymap.commands() in the real TUI; /vibe untouched (grep) |
| 12 | PASS | auto-open once per invocation when event.opencodeSessionID == ui.router.current() session and options.autoOpen !== false, from the event handler, never focus() (client.ts:176-190; grep: no `.focus(` in src/tui); client.test.ts auto-open tests 5/5 green (once, other-session, home route, autoOpen false, never focuses); close calls only input.close()/ui.panel.close() (view.ts:247-248, tui/index.ts:42); panel.test.ts "calls only input.close()" + client.test.ts "close releases the panel without any RPC or cancel path" green |
| 13 | PASS | store.ts: seq assigned at append BEFORE publisher/emit (:214-223), ring 200, 15 min closed retention with unref'd sweeper, max 50 invocations, DEFAULT_MAX_TOTAL_BYTES = 33554432, closed flag drops post-terminal appends; store.test.ts 27/27 green (incl. "src/activity never imports fs"); race safety: subscribe-then-snapshot + dedupe by (invocationId, seq) - client.test.ts:25/58/84, rpc-serve-activity "subscribe-then-snapshot overlap exactly once" + "recovers pre-subscribe events", e2e-activity re-subscribe mid-invocation + expired-history fallback green; nothing to disk (greps B1-B3) |
| 14 | PASS | invocationId = crypto.randomUUID() per createVibeAgent (src/vibe/index.ts:167); every event tagged; store re-tags with the record's own id/session so payloads cannot spoof (store.ts:217-221); per-invocation models + selector, no singleton merge (client.ts, model.ts); e2e-activity parallel (distinct ids/records/models) and concurrency-1 serialization tests green; broadcast honesty: rpc-serve-activity "broadcasts to every connected client (no session scoping in 2.4.1)" asserts delivery, docs + SECURITY.md state tags are render filters only |
| 15 | PASS | abort -> store.setStatus("cancelling") before the terminal event (execute.ts:155-161, session.ts:106-111); terminal event closes the record and late appends return null (store.ts:208,235-240); emitter-side post-terminal drop flag reset at prompt_submitted/session_created (activity.ts:253-254,311-318); d18b70b gate src/state/store.ts untouched (not in diff); e2e-activity "goes cancelling -> cancelled, drops late updates and cannot reopen" green; publish-activity cancel+late-updates test green |
| 16 | PASS (GLOBAL) | mapper discards thought text: activity.ts:448-453 emits reasoning_activity {active:true} and never reads update.content; progress.ts:123-129 neutral offer("reasoning","Reasoning"), chunkText never called for thoughts (progress.test.ts 6/6 green); RPC schema reasoning_activity = exactly {active} with additionalProperties:false (rpc.ts:262-272), oneOf per variant all additionalProperties:false; grep tests (tui/grep.test.ts 9/9, thought words banned in src/tui); e2e canary: THOUGHT_MARKER in two thought chunks + markdown plan appears in NO event/snapshot/log (e2e-activity.test.ts:541-548,656,752-753,867-868; unit vibe-activity-thought 3/3). Scope note: the pre-existing standalone Ink conversation view (consumer A, src/state/reducer.ts) still renders thought text; DoD(3) forbids changing consumer A, and the exception is disclosed honestly in docs/vibe-live-activity.md and the SECURITY.md append |
| 17 | PASS | two sanitize layers on every payload string (grep section C above; store.ts:210 applies layer 2 at append before ring/emit, rebuild-from-declared-fields); rpc-serve-activity "redacts secrets and strips ANSI on the wire" green; e2e CANARY_SECRET absent from all events/snapshot/logs; broadcast honesty documented (SECURITY.md append, docs/vibe-live-activity.md section "Broadcast honesty", rpc-serve broadcast test) |
| 18 | PASS | publisher rules locked and tested (publisher.test.ts 16/16): 75 ms text coalescing, consecutive identical reasoning collapsed, usage last-wins, lifecycle/tool/permission/error immediate, strict FIFO across invocations, final text flushed before terminal, emit throws/rejections absorbed; result.ts untouched |
| 19 | PASS | all suites green this review: root build/typecheck/lint/unit 22 files 294 tests/integration 7 files 48 tests/audit:mandate clean; plugin build/typecheck/npm test 24 files 258 tests incl. live loading-activity (real opencode 2.4.1, pty), rpc-serve-activity (real serve), publish-activity, e2e-activity (fake-agent `activity` 14-step scenario with THOUGHT_MARKER + CANARY_SECRET, README updated); verify script PASS; vibe-imports green |
| 20 | PASS | no `opencode run --prompt` anywhere in tests/scripts (grep: only negative comments); all automated tests fake-agent/serve/pty only; this review sent no model prompt (md5 unchanged, no orphans); the single live smoke test is manual, warned and documented (docs/vibe-live-activity.md "Manual live smoke test") and referenced by no automated test |

## 4. Hard-constraint checks (from the w10 handoff)

All PASS: src/tui (plugin and root) free of facade import, child_process/spawn/
exec/listen/net/http; no thought-content field names in the TUI subtree; no
storage.store/writeFile in src/activity/** or src/tui/**; no activity data to disk
anywhere; redaction at both sanitize layers on every RPC payload path; tool id
exactly delegate_to_mistral_vibe (live, twice: w7 suite + verify script); user
global config md5 7a8b27348638b9421dbc9bb6e0f1707a before == after everything; no
billable inference in tests; broken-tui-entry isolation test present and green;
vibe-imports.test.ts green; root eslint covers opencode-plugin/** (lint EXIT 0);
audit:mandate SCAN_DIRS unchanged; SECURITY.md append-only (diff-verified);
docs/review/** untouched; no new runtime deps (types-only devDeps only, approval
record in plan decisions); gates serial with true exit codes (section 1).

## 5. Accumulated deviations: adjudication

| deviation | adjudication |
|-----------|--------------|
| Facade installs the permission subscription whenever onActivity is set, even without permissionHandler | WAIVABLE: answerPermission no-ops when handler is undefined (src/vibe/index.ts:321-323); permission behavior identical; permission-bridge/fake-agent permission tests green |
| Events published while the RPC registration is still null are not emitted live | WAIVABLE: they remain in the store and snapshot/replay covers them (index.ts:122-124 comment); rpc-serve-activity replay test green |
| Store byte-budget eviction can trim an active invocation's oldest events under 32 MiB pressure | WAIVABLE by design: newest events kept so the terminal event still fits (store.ts:324-338); TUI renders "history expired - showing the latest snapshot"; store.test.ts covers |
| Layer-2 sanitize re-implements the pipeline instead of importing the core | WAIVABLE (locked design): deliberate defense-in-depth so a core regression cannot reach the wire; only the redactor is shared via the facade re-export |
| DoD(16) "ANYWHERE in the client" vs the unchanged standalone Ink conversation view (consumer A) | ADJUDICATED scope: DoD(3) forbids any consumer A behavior change, so the GLOBAL thought exclusion covers the activity/RPC/progress/OpenCode surface; the pre-existing Ink view exception is disclosed verbatim in docs/vibe-live-activity.md and the SECURITY.md append. Not a blocker; recorded for transparency |
| progress.ts changed beyond byte-identical | ADJUDICATED by the orchestrator (plan decisions item 4): the thought case at :123-129 is the only change, replaced with the neutral "Reasoning"; progress.test.ts updated in the same change; all other cases untouched (diff-verified) |

## 6. Blocking findings

None.

## 7. Critic verdict

proceed. All 20 DoD items PASS with evidence; all gates green serially with true
exit codes (root build/typecheck/lint/unit 22x294/integration 7x48/audit:mandate;
plugin build/typecheck/24 files 258 tests incl. the live opencode v2.4.1 loading,
RPC-serve and fake-agent e2e activity suites; verify script PASS); all grep and
hard-constraint checks hold; user config md5 unchanged; no billable inference; no
orphan processes; every deviation is waivable or adjudicated above.

Challenges considered and dismissed:
- "Late agent notifications could reopen a closed invocation": refuted by the
  emitter terminal flag (activity.ts) + store closed flag (store.ts:208) + the
  green e2e cancelling/cancelled/late-dropped test.
- "Subscribe-then-snapshot could lose or duplicate events": refuted by seq
  assigned at append before emit plus dedupe by (invocationId, seq); race tests
  green at unit, RPC-serve and e2e levels.
- "Thought text could leak via progress or the wire": refuted by the neutral
  progress case, the mapper discard, the additionalProperties:false schema and
  the e2e marker canary (marker in FAKE_AGENT_EVENTS, absent from every event,
  snapshot and log).
- "A broken TUI entry could break the tool": refuted by the live broken-entry
  isolation test (server entry + exact tool id + RPC alive, WARN stage=read).
- "SECURITY.md or docs/review were rewritten": refuted by diff (SECURITY.md
  append-only +56/-0; zero committed files under docs/review or docs/plan).

Decision blockers: none.
