# Final QA and Release-Readiness Audit — vibe-acp (Phases 0–3)

Date: 2026-12-12. Independent audit of the working tree at
`e1ffc45` plus the uncommitted Phase 3 / D4 changes. No source code was
modified by this audit; no live model calls were made by automation
(the D4 live evidence is the previously recorded isolated-instance run,
re-verified here against the code and the recorded runtime artifacts).
Roadmap: `implementation-roadmap.md`, archived at tag
`archive/process-docs-pre-v0.2.0`.

## 1. Executive summary and project health

The project is in good overall health: 747 automated tests pass across
the three packages, the mandate audit is clean over an expanded
155-file scan, and the recorded live D4 verification (park/continue,
wake, permission-ask, thinking fix) is consistent with the code as
inspected. No Critical findings. Two High findings were confirmed by
inspection (not by failing tests — both are interaction gaps the
current suites do not cover):

- **F1 (High): prestart-spare adoption silently disables elicitation.** Spare children are created without an elicitation handler, and `elicitation.form` is negotiated at initialize time, so every session that adopts the spare (the default path) can never use `ask_user_question`. R14 is effectively off by default whenever prestart succeeds.
- **F2 (High): idle retirement can fire mid-turn.** `retire()` has no in-flight guard, and the idle timer is armed at settle time and never cleared at turn start; a turn longer than the remaining idle window (15 min default) can have its child disposed mid-flight (self-healing via the unverified-inflight path, but the turn is lost).

Plus four Medium and several Low findings (Section 6). Release
recommendation: **conditional GO** — fix F1/F2 first (both are small,
localized), or explicitly accept them with documented workarounds.
F1 currently has no user-config workaround (there is no `prestart`
setting key), which raises its practical weight.

## 2. R1–R18 verification matrix

Independently checked against source + tests (not the recorded
statuses). "Verified" = code path + passing tests at the stated level.

| R | Item | Status | Evidence |
|---|------|--------|----------|
| R1 | Finish-reason mapping | Verified | `language-model.ts toFinishReason` + unit matrix |
| R2 | Title hook | Verified | `title.ts`, hook registration test, ownership logic in `sessions.ts` |
| R3 | thought_level category + first-write + surfaced errors | Verified | `thinkingOptionId`, core `category` mapping test, rejection-surfaces test |
| R4 | fs/terminal opt-out (plugins) | Verified | Wire assertion from fake-agent initialize params; CLI defaults unchanged (root suites) |
| R5 | Trust-gated AGENTS dedup + identity note | Verified | `instructions.ts` strip matrix incl. trust states; identity header in seed renders |
| R6 | Reasoning/tool/plan streaming | Verified | `stream.ts` unit + fake-agent wire (edit + todowrite exactly once) |
| R7 | Usage occupancy | Verified (unit-level brackets) | `usage.ts` arithmetic + tracker tests; no live `usage_update` capture sampled in automation |
| R8 | Catalogue cache + thinking_levels + output limits | Verified, with D7 limitation | Cache TTL/key tests; probe clamp tests; intermediate levels assumed (Section 6, F8) |
| R9 | Generation router | Verified | Router unit incl. stale-generation refusal |
| R10 | vibe-agent.json security split | Verified | Settings unit suite (file-only refusal, whole-map refusal) |
| R11 | Durable rows, inflight/replay/stale recovery | Verified | Persistence tests: restart resume, replay-proven recovery, unproven refusal, stale resend, pre-admission redelivery |
| R12 | Billing gate (D2) | Verified | `billing.ts` branch tests + gate tests; audit confinement (below) |
| R13 | Image forwarding + attachments | Verified | Store verify/corrupt/sweep tests; forward/swap/corrupt-refusal persistence tests; caps enforced in extraction |
| R14 | Elicitation forms | **Partial — see F1** | Mapping/wait unit tests pass; capability never advertised on spare-adopted sessions (default path) |
| R15 | Host-tools bridge, parks, wakes, steer | Verified live (D4) + wire e2e | Bridge auth/wire unit tests; fake-agent park/continue e2e; live D4 checks 1–4 PASS (QA D4 report) |
| R16 | Fork/rewind + catch-up | Partial | Fork wire-proven (`journal-0`); rewind stub-level only (F5); catch-up unit-proven |
| R17 | Prestart spare | Verified, with F1 interaction | Adoption/warm unit test; orphan checks green |
| R18 | Diagnostics + cost | Partial (deferred footer) | Notifier/log/RPC/cost unit tests; TUI cost footer deferred by design |

## 3. Functional and regression test results

Fresh executions this audit (all green):

| Suite | Result |
|---|---|
| Root build / typecheck / lint | clean |
| Root unit | 333/333 (22 files) |
| Root integration (fake-agent CLI/session/permissions/vibe) | 49/49 (7 files) |
| Provider unit | 133/133 |
| Provider integration (fake-agent wire + real-server loading) | 7/7 in `npm test` total 142 |
| Delegate plugin | 365/365 (29 files) + typecheck |
| Headless verify script (`docs/opencode-plugin-verify.sh`) | PASS (server+TUI loading, config unchanged `5dd9f294…`) |
| `scripts/audit-mandate.mjs` | clean (155 files) |

Test-quality assessment: the suites are genuinely strong where they
exist — fake-agent wire proofs (initialize capabilities, one
`session_new` across calls, bridge park over a real socket with the
real `bridge.mjs`, fork with journal replay), stub-level lifecycle
choreography (stale resend counts, pre-admission redelivery, replay
proof/refusal), and real-server loading tests for both plugins.
Gaps are listed in Section 7; the two High findings are precisely
interaction paths no test combines (spare × elicitation; idle timer ×
long turn).

Coverage highlights by area: ACP/session lifecycle and recovery —
strong. Images — hashing/store/corruption paths covered; behind-
checkpoint image delivery is text-only by design (documented).
Streaming/usage — converter and tracker arithmetic well covered;
no live `usage_update` capture exists (automation never prompts).
Bridge auth/permissions/parks/wakes — unit + wire + live D4.
Elicitation — mapping/wait well unit-covered; live render never
exercised, and F1 disables it on the default path. Fork — wire-proven;
rewind — stub only. Process/concurrency/cleanup — reap guard,
orphan checks, semaphore, per-session locks tested; plugin reload
routing tested (R9) but a real mid-turn reload is not (stream
interruption is documented behaviour). Discovery/thinking/caching —
thorough unit coverage incl. clamp probes on the stub. CLI/TUI and
delegate — root + plugin suites green (Ink shell tests are
timing-sensitive per AGENTS.md; none flaked in this run).
Windows/macOS — path/platform logic unit-simulated; no host-verified
run exists for either (pre-existing known gap).

## 4. Security and architecture assessment

Mandate enforcement is real and was verified adversarially in
earlier phases (the audit caught deliberately misplaced billing
literals and bridge imports before the scoped exceptions were added):

- Credential boundary: no `~/.vibe` reads except the documented
  model-metadata fields in `limits.ts` and the VIBE_HOME AGENTS.md
  content comparison in `instructions.ts` (compared, never logged).
  The sole account-data exception is `billing.ts`
  (`_identity/read`/`_account/read`), confined by audit to that one
  file; derived balance only, in memory. No API keys, no keyring,
  no Mistral SDK/hosts anywhere in scanned sources.
- Subprocess isolation: spawn by argv array with `shell: false` at
  every site (manager, taskkill, bridge descriptor, fake agent);
  `exec*` absent. POSIX detached process groups; Windows tree-kill
  via `taskkill /T` (no kill-on-close - documented D6 limitation,
  not a silent claim).
- Bridge authentication: random per-generation endpoint name (no
  secret in path), HMAC-SHA256 per-session token in env only,
  constant-time compare, wrong-token sockets destroyed pre-bind,
  stale-endpoint sweep by shape+age+ownership+liveness probe.
  `node:net`/`listen()` allowance is scoped by both ESLint and the
  audit to `bridge.ts`/`bridge.mjs` only (local IPC, no TCP).
- Attachment storage: content-addressed files 0600 in a 0700 dir,
  hash+size verified on every read, refs-only in session rows,
  swept when unreferenced, 256 MiB soft cap. Residual multi-process
  risk: F3.
- Configuration trust: security-relevant keys (`allowPayg`,
  `thinking*`, `hostTools`, `containment`) are file-only and refused
  from plugin options with a naming warning; cloned-project configs
  cannot relax them. `hostTools` defaults OFF (absent/null/empty);
  verified in settings tests and by the bridge only starting on an
  explicit list.
- Permission enforcement: one-time-only answers everywhere
  (`save: []`, never session/permanent grants); bridged native tools
  assert through OpenCode at execution; `permission.asked` on a
  parked call is rejected with the policy fix named (live-proven).
  Known partial: native Vibe permission *resources* are title-derived
  (F4) - prompts appear, but path/command-keyed user rules match
  poorly against prose titles.
- Dependency restrictions: allowlist clean; Phase 3 added no
  dependencies (bridge uses Node builtins; elicitation reuses the
  host ctx instead of `@opencode/client`); lockfiles current.

Architecture: layering intact (core never imports plugins/TUI;
plugins consume only the facade; provider is a consumer of
`opencode-acp-client/vibe`). The preserve-list in roadmap §6 holds.

## 5. Build and compatibility results

- Builds: root `tsc -p tsconfig.build.json` ✓ (shebang preserved on
  `dist/cli/main.js`); provider build copies `bridge.mjs` into
  `dist/` ✓; delegate typecheck ✓.
- Packaging: provider `npm pack --dry-run` = 136 files, includes
  `dist/bridge.mjs` and `dist/index.js` ✓. Root pack = **37,390
  files** (no `files` whitelist, no `.npmignore` - `node_modules`
  included): the tarball path is not currently usable for
  distribution; the documented install path (clone + build +
  `npm link`/`npm i -g .`) is unaffected. See F6.
- Loading: real-server loading tests pass for provider (publishes
  `vibe-agent` + fake models) and delegate (headless verify script,
  stats above).
- Platforms: Linux/WSL is the only host-verified environment (all
  suites + live D4). Windows-specific paths (named-pipe endpoint,
  taskkill teardown, win32 path normalization, 8.3/junction cwd
  comparison) are unit-simulated only; macOS `sun_path` logic is
  unit-covered via the pure endpoint function. No Windows/macOS
  host run has been recorded for any phase.

## 6. Findings ranked by severity

### Critical

None confirmed.

### High

**F1 — Prestart-spare adoption silently disables elicitation (R17×R14).**
Evidence: `sessions.ts` `warmSpareNow` creates the spare with
`handlers: {fs:false, terminal:false}` and no `elicitationCreate`;
`elicitation.form` is advertised (or not) at `initialize`
(`src/acp/client.ts buildAdvertisedCapabilities`), which for a spare
happens before adoption rewires anything. Every session adopting the
spare (the default path when prestart succeeds) therefore never
advertises the capability, and Vibe's `ask_user_question` stays
disabled - with no warning to the user. Impact: R14 feature
inoperative by default; only a failed/absent spare (fresh spawn with
handler) enables it. Affected: `opencode-vibe-provider/src/sessions.ts`
(warmSpareNow/openEntry adoption), `src/acp/client.ts` (advertised
capabilities fixed at initialize). Reproduction: enable prestart
(default), use a `vibe-agent/*` model in a session that adopts the
spare, observe no elicitation capability/dock for Vibe questions;
compare with `prestart:false` registry dep (not user-configurable
today - no settings key exists, so end users currently have NO
workaround). Recommended correction: create the spare with the
elicitation handler dispatching through the same holder pattern as
events/permissions (depth: small), or defer spare creation until the
session's elicitation wiring is decided per-session. Release-blocking:
**Yes for claiming R14 complete; conditional for release** if the
limitation is documented and elicitation is treated as opt-in until
fixed.

**F2 — Idle retirement can kill a long-running turn (no in-flight guard).**
Evidence: `touch()` arms the idle timer at settle and nothing clears
it at turn start (`idleTimer` only touched in `touch`/`disposeLive`);
`retire()` checks only `kind === "live"`. A turn starting just after
a settle runs against a timer with up to `idleTimeout` (15 min
default) remaining; exceeding it disposes the agent mid-prompt. The
inflight machinery then treats it as an unknown-outcome failure:
current turn lost, next turn must replay-prove or refuse. Impact:
long coding turns (>15 min is realistic for this provider's use
case) can be killed by our own housekeeping. Affected:
`sessions.ts` `touch`/`retire`/`turn`. Reproduction: set
`idleTimeoutMinutes` small (e.g. 1) in settings, run a turn that
streams >1 min after a previous turn settled in the same session;
observe disposal mid-turn. Recommended correction: track
turn-in-flight on the entry (set at dispatch, cleared at settle) and
make `retire()` skip + re-arm while in flight (PVLPM's `idle()` does
exactly this, incl. park/queue checks). Release-blocking: **Yes,
recommended fix before release** (small, localized).

### Medium

**F3 — Session store is last-write-wins across processes; attachment sweep is single-process-scoped.**
`FileSessionStore.save` overwrites the whole JSON file from this
registry's in-memory rows; two OpenCode processes sharing a config
dir can clobber each other's rows (loss -> re-seed, not corruption).
`sweepAttachments` keeps only refs from this process's entries, so
one process can delete payload files the other's rows reference
(missing-attachment refusal on its next image turn). Affected:
`store.ts`, `sessions.ts` (`persistAll`, `sweepAttachments`).
Reproduction: two registries on one store path interleaving saves;
or sweep with a second registry's refs only on disk. Correction:
merge-on-save (re-read + union by sessionID before write) and sweep
against on-disk rows as well as memory. Blocking: No (single-process
is the documented norm; failure mode is refusal/re-seed, not data
corruption beyond loss).

**F4 — Native Vibe permission resources are prose titles.**
`permission-bridge.ts` maps by ACP kind with the request title as the
resource (`"Run: npm test"`), so OpenCode rules keyed on real paths/
commands match poorly - prompts still appear (fail-safe direction),
but user policy intent is weakened. Pre-existing partial (roadmap
row 33), unchanged by Phases 0-3. Affected:
`opencode-vibe-provider/src/permission-bridge.ts` (and delegate twin).
Correction: PVLPM-style tool-name+field mapping (needs announced
tool-call correlation in the facade permission payload). Blocking:
No (documented partial; prompts still gate).

**F5 — Rewind has no wire-level test.** `_rewind/to` is proven only
at registry/stub level; the fake agent has no rewind scenario, and
no live rewind was exercised. Fork is wire-proven. Affected:
`tests/fake-agent/fake-agent.mjs`, `sessions.ts` applyRevertLive.
Correction: fake `_rewind/to` handler + wire test mirroring fork.
Blocking: No (fallback-to-seed bounds the blast radius).

**F6 — Root package has no `files` whitelist (37,390-file tarball).**
`npm pack --dry-run` includes `node_modules/` and everything else;
the tarball distribution path is unusable. Affected: root
`package.json` (no `files`, no `.npmignore`). Correction: add
`files: ["dist","bin","docs","README.md","LICENSE"...]` (match the
provider package's implicit-but-working pack). Blocking: No for the
documented clone+build+link install; Yes if an npm tarball release
is planned.

**F7 — Ephemeral (session-id-less) calls bypass the billing gate.**
The gate lives in `SessionRegistry.allowanceGate`; the ephemeral
fallback in `language-model.ts` sends prompts with no identity/
account read. The host normally stamps `x-opencode-session-id` on
every request (all live traffic took the persistent path), so this
only matters if that header is ever absent - defence-in-depth gap
in a fail-closed control. Correction: run the same gate in the
ephemeral path (needs a session id for the whoami reads; absent id
should fail closed when billing readers are wired). Blocking: No.

**F8 — Park abandonment semantics are reasonable but untested live.**
If the host never continues a parked turn, the next ordinary prompt
is treated as a continuation (error reply to a possibly-dead
transport, detached turn resumed). Behaviour is defensible and
unit-covered for the happy path; the abandon-then-new-prompt path
has no test. Affected: `sessions.ts` `continueParked` entry check.
Blocking: No.

### Low

**F9 — Intermediate thinking levels assumed confirmable (D7).**
Only the strongest level is probe-verified; e.g. deepseek `xhigh`
retained while `max` was excluded. Explicit selection of a clamped
intermediate level fails closed at turn time (safe, loud). Accepted
limitation, documented.

**F10 — Discovery probe side effects.** Each uncached discovery now
spawns 1 + #models agents and writes shared Vibe user config
(model/thinking defaults) during probes - the same side-effect class
as PVLPM's discovery switches, amortized by the 6 h cache. Probe
failures warn via notifier. Acceptable; noted for transparency.

**F11 — Catalogue cache key is `"path-default"` when no binary is
configured**, so a PATH change within the 6 h TTL serves stale model
data. Documented deviation (D4-era decision); bounded by TTL.

### Informational

- **F12** — R18 TUI cost footer still deferred (RPC cost surface ships).
- **F13** — Windows/macOS host verification absent for all phases
  (named-pipe bridge, taskkill teardown, win32 path handling are
  unit-simulated only). Linux/WSL is the only live-verified host.
- **F14** — Behind-checkpoint swallowed deliveries are text-only
  (their images are not forwarded); documented in `docs/vibe-provider.md`.

## 7. Missing coverage and residual risks

- Spare × elicitation interaction (F1) and idle-timer × long-turn
  (F2): no tests combine these paths.
- `_rewind/to` wire scenario (F5); live rewind/fork against real
  vibe-acp (fork is fake-wire-proven only).
- Live elicitation dock render (R14) never exercised in a real TUI.
- Live `usage_update` capture for R7 brackets (unit arithmetic only).
- Multi-process store/sweep interleavings (F3).
- Park abandonment path (F8); mid-turn plugin reload (stream
  interruption is documented behaviour, untested end-to-end).
- Windows/macOS smoke (F13): named pipe, taskkill, path casing.
- Long-turn (>15 min) live behaviour - see F2.

## 8. Prioritized remediation plan

1. **F2** - in-flight guard in `retire()` (+ re-arm), with a
   regression test (small idle timeout + held turn). Pre-release.
2. **F1** - wire elicitation through the spare holder (or create
   spares with the handler when the surface is proven), + adoption
   test asserting capability on the adopted child. Pre-release if
   R14 is claimed; otherwise document as known limitation.
3. **F6** - root `files` whitelist (if tarball release is intended).
4. **F3** - merge-on-save + sweep against on-disk rows.
5. **F7** - ephemeral-path billing gate fail-closed.
6. **F5** - fake `_rewind/to` scenario + wire test.
7. **F4** - tool-name/field permission mapping (larger roadmap-worthy
   item, not a quick fix).
8. F8-F11 - tests/docs as touched.

## 9. Manual verification still required

- Live elicitation dock render (ask_user_question in a real TUI),
  after F1 is fixed.
- Live fork and rewind in a real session (host fork/revert events).
- A >15 min live turn after the F2 fix (or accept the guard's unit
  proof).
- Windows smoke: provider + bridge named pipe + taskkill teardown.
- Multi-process same-config smoke if that deployment is supported.

## 10. Release-readiness assessment

**Conditional GO.** No Critical findings; security posture is strong
and mechanically enforced (audit clean over 155 files, scoped
exceptions only where deliberated and recorded). The implementation
is coherent across R1-R18 with the two recorded partials (R16 rewind
proof level, R18 footer) and the D4/D7/D8 decisions holding.
Recommended pre-release actions: fix **F2** (small, prevents
self-inflicted long-turn failures) and either fix **F1** or ship
with elicitation explicitly documented as unavailable on
spare-adopted sessions; fix **F6** before any tarball-based
distribution. With those, the project is ready for practical use
on Linux/WSL; Windows/macOS should be labelled best-effort until a
host smoke pass exists.


## Remediation addendum (2026-12-12)

All High/Medium findings were remediated in the working tree (uncommitted
at time of writing). No security boundary was weakened and `hostTools`
remains off by default.

| ID | Root cause | Correction | Regression tests | Result |
|---|---|---|---|---|
| F1 | Spare created without elicitation handler; capability fixed at initialize | Spare created WITH handler dispatching through the adoption holder; holder wired at adoption | Spare adoption elicitation test (capability present at spare creation, request answered after adoption) | Pass |
| F2 | Idle timer armed at settle, never cleared at turn start; `retire()` had no in-flight guard | Clear timer + set `turnInFlight` at dispatch; `retire()` re-arms and skips while in flight/parked; cleared on settle/failure/continuation | Long-turn test across the idle window (held turn survives, single create) | Pass |
| F6 | Root package had no `files` whitelist (37,390-file tarball) | `files: ["dist/","bin/","README.md"]` | Real pack + install-from-tarball: 271 files, deps resolve, CLI `--help` runs, facade imports | Pass |
| F3 | Whole-file last-write-wins; sweep only consulted in-memory refs | Merge-on-save with deletion tombstones in both stores; sweep consults on-disk rows too | Two-writer merge/tombstone test; cross-process sweep retention test | Pass (residual: simultaneous save race window remains, bounded by atomic rename) |
| F4 | Resources were prose titles | Core summary now carries `rawInput`; both bridges map known tool names to action+field (missing field = refuse), paths normalized relative to session cwd; kind-table fallback preserved | Provider + delegate mapping suites (name/field/missing-field/fallback) | Pass |
| F5 | No `_rewind/to` fake scenario | Fake agent serves literal `_rewind/to` (journal truncation + event); wire e2e asserts `journal-0` + `restoreFiles:false` + trimmed redelivery | Provider integration rewind e2e | Pass |
| F7 | Ephemeral path had no billing gate | Shared `readBalance`/`allowanceRefusal` helpers; ephemeral execute gates after setModel, before dispatch, fail-closed | Ephemeral spent-allowance refusal test (no prompts sent) | Pass |
| F8 | Park abandonment untested | Tests: dispose-mid-park fails park with abandonment reply; ordinary prompt after park resumes turn with error reply | Host-tools abandonment tests ×2 | Pass |

Final gates after remediation: root unit 333/333, root integration
49/49; provider 153/153 (25 files, incl. real-server loading);
delegate 365 passed + 2 skipped on the full run, with the
loading-activity suite passing on isolated re-run (one 503 boot flake
observed under full-suite load, green alone - timing-sensitive per
AGENTS.md); build/typecheck/lint clean; audit clean (155 files).

Revised release assessment: **GO** (Linux/WSL). F1/F2/F6 closed;
F3/F4/F5/F7/F8 remediated as above. Remaining documented limitations:
intermediate thinking levels assumed confirmable (D7), rewind proven
at wire level against the fake agent only, multi-process store race
window (bounded), Windows/macOS host-unverified (F13), R18 TUI footer
deferred. No unresolved release-blocking issue remains.

### Files modified per finding (remediation, 2026-12-12)

- **F1 (spare elicitation):** `opencode-vibe-provider/src/sessions.ts`
  (holder elicitation field, spare created with handler, adoption
  rewiring); tests: `opencode-vibe-provider/tests/helpers/stub-agent.ts`
  (elicitation capture in runTask),
  `opencode-vibe-provider/tests/unit/fork-rewind.test.ts` (adoption test).
- **F2 (idle retire mid-turn):** `opencode-vibe-provider/src/sessions.ts`
  (`turnInFlight`, timer clear at dispatch, retire guard + re-arm,
  continuation/failure clearing); tests:
  `opencode-vibe-provider/tests/unit/sessions.test.ts` (F2 regression),
  `tests/helpers/stub-agent.ts` (`holdRunTaskTimes`).
- **F6 (root packaging):** `package.json` (`files` whitelist:
  `dist/`, `bin/`, `README.md`). Verified by pack + install-from-
  tarball (271 files, CLI runs, facade imports).
- **F3 (multi-process store/sweep):** `opencode-vibe-provider/src/store.ts`
  (merge-on-save + tombstones in both stores),
  `opencode-vibe-provider/src/sessions.ts` (deleted-ID tracking,
  disk-aware sweep); tests:
  `opencode-vibe-provider/tests/unit/attachments.test.ts` (merge),
  `opencode-vibe-provider/tests/unit/persistence.test.ts`
  (cross-process sweep retention).
- **F4 (permission resources):** `src/core/permissions.ts` (`rawInput`
  on the summary), `src/permissions/manager.ts` (populate it),
  `opencode-vibe-provider/src/permission-bridge.ts` (name/field mapping),
  `opencode-plugin/src/permission-bridge.ts` (same mapping),
  `opencode-vibe-provider/src/sessions.ts` +
  `language-model.ts` (cwd in bridge context),
  `opencode-plugin/src/execute.ts` (cwd in bridge context); tests:
  `opencode-vibe-provider/tests/unit/permission-bridge.test.ts` (new),
  `opencode-plugin/tests/unit/permission-bridge.test.ts` (F4 cases),
  `opencode-vibe-provider/tests/unit/language-model.test.ts` (fixture).
- **F5 (rewind wire coverage):** `tests/fake-agent/fake-agent.mjs`
  (`_rewind/to` handler, load `configOptions` under model scenario);
  tests: `opencode-vibe-provider/tests/integration/provider-fake-agent.test.ts`
  (rewind e2e).
- **F7 (ephemeral billing gate):** `opencode-vibe-provider/src/billing.ts`
  (`readBalance`/`allowanceRefusal` helpers),
  `opencode-vibe-provider/src/language-model.ts` (ephemeral gate),
  `opencode-vibe-provider/src/sessions.ts` (gate refactor onto helpers),
  `opencode-vibe-provider/src/index.ts` (readers + allowPayg wiring);
  tests: `opencode-vibe-provider/tests/unit/language-model.test.ts`
  (ephemeral refusal), `tests/unit/billing.test.ts` (reader params).
- **F8 (park abandonment):** tests only -
  `opencode-vibe-provider/tests/unit/host-tools.test.ts` (dispose-mid-park,
  missing-continuation resume),
  `opencode-vibe-provider/tests/helpers/stub-agent.ts` (hold-count +
  dispose-releases hold). No product-code change was needed: existing
  abandonment paths (`failPark` on dispose/close) proved correct.
- **Docs:** `docs/qa/final-qa-report.md` (this addendum),
  `implementation-roadmap.md` (remediation note, section 9), archived at tag
  `archive/process-docs-pre-v0.2.0`.

## Final independent regression audit (2026-12-12, post-remediation)

Fresh executions in this audit (no live model calls): root build/
typecheck/lint clean; root unit 333/333; root integration 49/49;
provider 153/153 (unit + fake-agent integration + real-server
loading); delegate 365 passed (29 files, green on the full run this
time) + typecheck clean; headless verify script PASS (config hash
unchanged `5dd9f294...`); mandate audit clean (155 files).

| ID | Final status | Independent evidence |
|---|---|---|
| F1 spare elicitation | **Resolved** | Code: spare created with holder-dispatched `elicitationCreate` (`sessions.ts` warmSpareNow), rewired at adoption. Test: adoption elicitation regression (capability present at spare creation, request answered post-adoption). |
| F2 idle retire mid-turn | **Resolved** | `turnInFlight` set at dispatch, cleared at settle/failure/continuation; `retire()` skips + re-arms while in flight/parked; timer cleared at dispatch. Test: held turn survives 3x idle window, single create, no disposal. |
| F3 multi-process store/sweep | **Resolved with residual** | Merge-on-save + tombstones (`store.ts` mergeRows, registry deleted-IDs); sweep consults on-disk rows. Tests: two-writer merge/tombstone, cross-process sweep retention. Residual: simultaneous-save race window (atomic rename bounds corruption to row loss, never torn reads). |
| F4 permission resources | **Resolved** | Core summary carries `rawInput`; both bridges map known tools by name+field (missing field refuses), paths normalized to session cwd, kind fallback preserved. Tests in both packages (mapping matrices, fixture updated to structured input). |
| F5 rewind wire coverage | **Resolved** | Fake `_rewind/to` (journal truncation + event); wire e2e asserts `journal-0`, `restoreFiles:false`, trimmed redelivery. |
| F6 root packaging | **Resolved** | `files` whitelist in root package.json. Fresh pack: 271 files, no `node_modules`; install-from-tarball verified (deps resolve, CLI `--help` runs, facade imports). Clone/build/link path re-verified (`node dist/cli/main.js --help` exit 0, shebang intact). Provider pack: 137 files incl. `dist/bridge.mjs`. |
| F7 ephemeral billing gate | **Resolved** | Ephemeral execute gates via shared `readBalance`/`allowanceRefusal` after setModel, before dispatch, same settings semantics as persistent path. Test: spent allowance rejects with zero prompts sent. |
| F8 park abandonment | **Resolved (coverage)** | Tests: dispose-mid-park fails park with abandonment reply; ordinary prompt after park gets error reply and turn resumes. No product change needed - existing `failPark` paths proved correct. |

Security reassessment: no boundary weakened by remediation -
`hostTools` still default-off (bridge only starts on an explicit
file allowlist), billing literals still confined to `billing.ts`
(audit-enforced), bridge `node:net` allowance still scoped to the
two bridge files, permission mapping strictly refusal-prone
(missing field = deny), attachment/store merge preserves
hash-verification, no new dependencies anywhere. F4's `rawInput`
plumbing is request-scoped and never logged by the core.

Remaining limitations (unchanged, documented): intermediate
thinking levels assumed confirmable (D7); rewind proven against
the fake agent only, not live Vibe; multi-process simultaneous-
save race window (F3 residual); Windows/macOS host-unverified;
R18 TUI cost footer deferred.

**Final verdict: GO** for practical use on Linux/WSL via both
supported install paths (clone/build/link and tarball). No
release-blocking issues remain. Windows/macOS should be labelled
best-effort until a host smoke pass exists.

## F9 - Model-selection confirmation failure (2026-12-12, resolved)

**Severity: High (release-blocking until fixed). Status: RESOLVED +
live-reverified.**

### Observed failure

In a long-lived live session, selecting `deepseek-4.1` failed every
attempt with: `agent did not confirm model selection 'deepseek-4.1'
for session ... (value 'mistral-large-4')`, retried by the host
without success (screenshot in the task record). The same signature
had appeared in discovery during D4 (switches after the first in a
session returned the previous model), initially misattributed to
probe interference and worked around for thinking levels by
fresh-session probing.

### Root cause

vibe-acp's `session/set_config_option` response snapshot for the
`model` option can lag one write: the first model switch in a
session confirms normally, but a later switch returns the *previous*
model in its snapshot even though the switch is applied. Evidence
converging on this: (1) D4 live turns (first switch per fresh
session) confirmed DeepSeek and `runtime-state.json` showed
`active_model = deepseek-4.1`; (2) discovery switches after the
first in one session consistently returned the prior model
(`mistral-large-4`) regardless of probing; (3) the screenshot
session (many prior config writes) failed permanently on switch
while fresh sessions worked. Alias/canonical mapping, published
variants and thinking configuration were ruled out: the alias
grouping is correct (deepseek-4.1 published once, confirmed
`high` thinking), and the failure occurs at the model step before
any thinking write.

### Correction (smallest reliable, fail-closed preserved)

`SessionManager.setConfigOption` (`src/session/manager.ts`): for
`configId === "model"` only, a confirmation mismatch re-issues the
identical write **once** and requires the second response to confirm
the requested model; otherwise it throws as before and no prompt is
dispatched. Thinking and other options keep strict single
confirmation (clamp detection for the discovery probe intact).
Persistent sessions are not abandoned: the registry's pinning logic
is unchanged, and a confirmed-after-retry switch updates
`live.modelId` exactly as a first-try confirmation does.

### Regression coverage

- Root unit (`tests/unit/session.test.ts`): stale-once
  acknowledgement accepted on re-issue (2 requests); never-confirms
  still throws after exactly 2; thinking mismatch does NOT re-issue
  (1 request, clamp detection preserved).
- Provider integration with fake `stale-model` scenario (snapshot
  lags one write, switch applied): fresh DeepSeek select,
  fresh Mistral select, Mistral->DeepSeek, DeepSeek->Mistral, and
  five consecutive selections all complete with prompts dispatched.
- `model-never-switches` scenario: turn rejects with the confirm
  error and **zero** `session_prompt` events (fail-closed proof).
- Unit: model+thinking combined switch across turns
  (`sessions.test.ts` F9 case 6).

Affected files: `src/session/manager.ts`,
`tests/fake-agent/fake-agent.mjs` (stale/never-switch modifiers),
`tests/unit/session.test.ts`,
`opencode-vibe-provider/tests/integration/provider-fake-agent.test.ts`,
`opencode-vibe-provider/tests/unit/sessions.test.ts`.

### Live re-verification (isolated interactive instance, 2026-12-12)

One long-lived session on mistral-large-4 (turn completes), model
switched in-TUI picker to deepseek-4.1 ("Switched model to
deepseek-4.1", turn completes in 11.3 s reporting the code), then
switched back to mistral-large-4 (turn completes in 5.6 s; host DB
latest assistant model `vibe-agent/mistral-large-4`, finish stop).
This is the screenshot's exact condition (existing session, prior
config writes, switch to DeepSeek) now succeeding in both
directions. Cleanup verified as in the D4 report (instance stopped,
temp dirs removed, real config md5 unchanged, `hostTools` default
unchanged).

### Remaining limitations

- If a future Vibe build's snapshot lags by more than one write, the
  single re-issue will still fail closed (safe, but the user must
  start a new session) - the observed lag is exactly one write.
- An explicitly selected thinking level that Vibe clamps still
  fails closed by design (D8); only the published default is probed.

### Revised release assessment

F9 resolved and live-reverified. The earlier GO verdict stands,
now without the model-selection blocker: **GO** on Linux/WSL.

## F9 correction / F10 - Agent-pinned model snapshot (2026-12-12, resolved)

The F9 section above was superseded the same day: the user hit the
identical error in a NEW session on the Windows desktop instance,
which the one-write re-issue cannot fix. Re-investigation found
the actual root cause (the F9 "lagging snapshot" explanation was
wrong - no lag independent of this mechanism was ever observed):

**Root cause.** Vibe sessions opened under a named agent whose
definition pins `active_model` (project `.vibe/config.toml`
`default_agent`, e.g. `gem-orchestrator` pinning
`mistral-large-4`) never reflect model writes in their config
snapshot: every `session/set_config_option` response shows the
pinned model, even though the switch persists to shared config
(verified: `config.toml` `active_model` updated while snapshots
stayed pinned; switching the agent to `default` surfaced the
previously "failed" writes). Model confirmation therefore failed
permanently for every non-pinned model in such projects - fresh
sessions included. The earlier live verifications ran in projects
without a pinned default agent, which is why they passed.

**Correction.** Consumers now reset a pinned `agent` selection to
`default` (itself a confirmed write) before model selection:
provider `run()` pinning (`agentResetOptionId` in
`opencode-vibe-provider/src/prompt.ts`, applied in
`sessions.ts`), discovery probing (`discovery.ts`), and the
delegate tool when a per-call model is requested
(`opencode-plugin/src/execute.ts`). The F9 one-write re-issue in
the core manager is retained as defense-in-depth; fail-closed
confirmation is unchanged everywhere. Affected files also:
`tests/fake-agent/fake-agent.mjs` (new `agent-pinned` scenario
simulating the pin semantics exactly), stub harness, and tests in
both plugins (reset-once unit test, wire test asserting
agent-reset precedes the model write, delegate invocation-order
test).

**Live verification (Windows, the failing environment).** Raw-wire
probes against `vibe-acp.exe` reproduced and bisected the pin;
then the real provider registry under Bun with cwd inside this
repo (`.vibe/config.toml` default_agent pin active) completed a
`deepseek-4.1` turn (`end_turn`, exact reply) and a switch back to
`mistral-large-4` - the screenshot's exact condition. Full gates:
root unit 336 + integration 49, provider 158, delegate 368, lint,
typecheck and mandate audit (155 files) all clean.

**Operational note.** A running OpenCode server keeps the code it
loaded at startup: the desktop instance must be restarted to pick
up this fix (same as any plugin rebuild).

### Revised release assessment (post-F10)

The F9 "resolved" claim above is corrected by this section; with
F10 fixed and live-verified on Windows as well as WSL, the verdict
is again **GO** - now covering the pinned-agent project
configuration that triggered the original report. Remaining
limitations unchanged from the F9 section (explicit clamped
thinking selections fail closed by design, D8).

## F11 - Thinking snapshot is stale; confirmation by persisted write (2026-12-12, resolved)

Reported immediately after the F10 fix and a restart: model
selection now confirmed, but the turn failed with `agent did not
confirm thinking selection 'xhigh' ... (value 'high')` for the
UI-selected Xhigh variant on deepseek-4.1.

**Root cause.** Raw-wire probes against the Windows `vibe-acp.exe`
proved the `thought_level` response snapshot never moves on
thinking writes (any level, fresh or reused session, any model):
it always shows the model's catalog default. The writes themselves
persist per-model to shared config (`[[models]] thinking` in
`~/.vibe/config.toml`, Vibe's own preference mechanism - the value
generation runs at). The D8 snapshot-equality confirmation
therefore measured a stale display field, misread since D4 as a
backend clamp, and refused every non-default variant. Model
confirmation was unaffected (model snapshots do move, modulo the
F10 agent pin).

**Correction.** Confirmation for `thought_level`-category options
is now the write acknowledgement plus advertised-choice validation
in the core manager (a missing option in the response, an
unadvertised level, or a rejected write still fails closed before
any prompt); model and other options keep exact snapshot equality.
Discovery publishes all advertised levels unfiltered and its probe
now only reads the snapshot-displayed default level per model
(fresh session, agent pin reset, model select); catalogue cache
schema bumped to v2 so stale filtered catalogues re-probe. D8 is
recorded as revised in the roadmap; D7's revisit trigger fired.

**Coverage.** Root unit: stale-snapshot thinking write accepted
(1 request), missing-option thinking response still throws,
non-categorised option mismatch still strict. Provider discovery
tests rewritten to the new semantics (all levels published,
default probed); stub harness updated (snapshot shows catalog
default; thinking writes acknowledged). Live Windows proof:
provider registry under Bun, pinned-agent repo cwd,
`deepseek-4.1` + `xhigh` turn and `deepseek-4.1` + `low` turn both
`end_turn` with exact replies. Full gates: root unit 338 +
integration 49, provider 158, delegate 368 (one loading-suite
boot 503 flake, green on isolated re-run), lint, typecheck and
mandate audit (155 files) clean.

**Remaining limitation.** If Vibe's generation backend were to
clamp a persisted level server-side, the snapshot could not show
it; no such clamp was observed (the only "clamps" ever recorded
were this stale-snapshot artifact). Model selection remains
strictly snapshot-confirmed.

### Revised release assessment (post-F11)

**GO** stands, now with thinking-variant selection working as
published on Windows and WSL. A running server must restart to
load the fix, as before.

## F12 - Fixed 120 s prompt timeout cut long streaming turns (2026-12-12, resolved)

**Observed failure.** In a live WSL OpenCode session on the provider
(`mistral-large-4`, thinking `high`), the first turn of a large
reconstruction task seeded 395,125 input tokens and streamed for 121 s
(first token at +23 s, 8,791 output tokens) before failing with
`ACP request session/prompt timed out after 120000ms`, mid-sentence. The
OpenCode-side retry then returned a truncated `stop`. Not a quota or
context limit: the prompt dispatched and streamed (a billing-gate refusal
happens before dispatch), and 395k input is well under the published
1,048,576 context.

**Root cause.** `AcpClient.request` raced `session/prompt` against the
fixed `requestTimeoutMs` (default 120 s) with no reset on streaming
activity. Short turns never reached it; any Vibe generation over two
minutes was cut regardless of progress.

**Correction.** `session/prompt` now uses an inactivity window
(`promptIdleTimeoutMs`, default 300 s) reset by that session's updates
(and reverse requests carrying the session id); foreign-session updates
never reset it, and control requests keep the fixed timeout. On expiry
the session manager sends `session/cancel`, runs cancel hooks, closes the
store turn so late notifications are dropped by the turn-closed gate,
rejects with `PromptIdleTimeoutError`, and ignores any late prompt
response (`timedOut` flag). Provider poison/re-seed recovery is unchanged,
so no new prompt is dispatched onto an uncertain turn. Configurable via
client `config.json`, facade config, and provider plugin option /
`vibe-agent.json`. Compaction and seeding logic untouched.

**Coverage.** New fake-agent scenarios `prompt-slow-stream` and
`prompt-stall`; AcpClient unit tests for reset, foreign-session
isolation, reverse-request activity, and retained fixed timeout;
SessionManager unit tests for beyond-fixed-timeout completion and
cancel-on-idle with late-update/response dropping plus session reuse;
integration suite `tests/integration/prompt-idle-timeout.test.ts`
(scaled-down timers, no real-minute waits); config defaults and provider
settings tests. Full gates: root unit 245 + integration 46, provider 159
(including real-server loading), build/typecheck/lint clean, mandate
audit clean (107 files).

**Remaining limitation.** A prompt silent for the full window still
times out by design (a stalled agent must not hang the session); a
permission request resets the window at arrival, but deliberation
silence beyond the window after that cancels the turn. The window is
configurable. A running OpenCode serve must restart to load the fix.

### Revised release assessment (post-F12)

**GO** stands, with long streaming prompts no longer bounded by the old
120 s wall clock. Note: the local `v0.1.0` tag (c3f1f37) predates this
correction; retag at the fix commit (or release as v0.1.1) before pushing.

## F13 - Plugin-created elicitation forms never reach live GUI/TUI clients (2026-12-12, mitigated)

**Observed failure.** In a live WSL session the assistant turn parked on
`ui.ask_user_question` (`status=running`, no output) while the chat text
said it needed an answer; no question form appeared in the active
client. The elicitation bridge would have waited up to 30 minutes.

**Investigation (throwaway real serve, probe plugin, real TUI under pty;
no model prompts sent).** The native `session.form` API works end to end
through the plugin: create/list/get/reply/cancel, correct session
association, answered-state resolution, and `form.replied` delivery to
plugin subscribers all verified on OpenCode 2.5.1. The failure is in
event tagging: HTTP-created forms publish `form.created` with
`location:{directory}` in the envelope, while plugin-created forms
(promise and effect flavors; an extra `location` create input is
ignored) publish with **no location**, so location-scoped GUI/TUI
subscribers miss them live. The same form renders in the TUI when it
already exists at attach time (list hydration), and an HTTP-created form
renders live. Form payloads are identical across paths; `Form.Detail`
exposes no viewed signal (pending/answered/cancelled only). Native
question-tool prompts are created server-side with location context and
are unaffected.

**Correction.** The native plugin form interface is retained (forms are
created, hydrated on client open, and answered normally). `handleElicitation`
now applies a 120 s unseen grace (`DEFAULT_UNSEEN_GRACE_MS`): a form still
pending after the grace is cancelled host-side and the elicitation
resolves as `cancel`, so Vibe restates the question in ordinary chat
instead of the session hanging. Answers within the grace (including after
reopen/hydration) resolve as before; abort and overall-timeout behavior
unchanged; no orphaned forms (host-side cancel) or pending requests.

**Coverage.** Unit: grace cancel and in-grace accept
(`tests/unit/elicitation.test.ts`). Real-server:
`tests/integration/form-visibility.test.ts` pins the API lifecycle, the
upstream live-push gap (plugin-created form broadcast unscoped but not
rendered live by the attached TUI), hydration rendering, and HTTP live
rendering. End-to-end: `tests/integration/elicitation-e2e.test.ts`
drives a fake ACP agent's mid-prompt `elicitation/create` through the
real provider on a real serve - answering the created form via the form
API resumes the turn with the answer, and grace expiry cancels the form
(state `cancelled`, no orphan) with the turn continuing in chat.
Interactive verification (pty TUI driven by keystrokes): the hydrated
form's dock renders options + `enter submit` hints, a single Enter
answers it, and the form resolves `answered` with the selected value.
Native question tool comparison: the installed serve exposes no
model-free trigger for the native question tool (no question routes in
its OpenAPI surface, no CLI/SDK invoke path; it is model-invoked only),
so comparison uses HTTP-created forms (server-internal creation path
with location context, renders live in the TUI) as the proxy, isolating
the failure to plugin-path event tagging. Gates: provider 182 tests
(incl. real-server loading; load-sensitive boot flakes under
full-suite sequencing are retried once at boot), root 245 unit + 46
integration, build/typecheck/lint clean, mandate audit clean.

**Remaining limitation.** Until OpenCode tags plugin-published
`form.created` events with location, Vibe questions created mid-turn may
not pop up in an already-open client; they render on session
open/refresh within the grace window (interactive TUI answer by
keystroke verified), after which the chat fallback applies. Desktop GUI
live-push was not independently driven (no GUI automation available to
the agent; desktop processes were present on the Windows host) - the
same location-scoped subscription model applies, so verify once on the
desktop client after restarting. A running serve must restart to load
the mitigation.

**Bridged-question fallback (tested).** When no elicitation surface
connects (loopback-only on an unregistered plain serve) and the
operator enables it file-only (`hostTools: ["question"]`), Vibe can
call OpenCode's native `question` tool through the R15 bridge instead:
the tool executes server-side, its dock renders **live** in the
attached TUI (location-tagged by the server step path), Enter answers
it, and the result returns over the bridge to resume the turn
(proven end-to-end on a real serve with the fake agent's
`bridge-question` scenario). The bridged path is not the default
(bridge remains off unless explicitly enabled, per-tool allowlist,
no permission bypass) and carries the bridged-call continuation bound
rather than the 30-minute elicitation bound, so loopback elicitation
stays preferred wherever a registered service exists.

**Topology confirmation (upstream #49269, 2026-12-13).** Live
inspection of the reporting machine matches the issue exactly: Desktop
logs show `wsl sidecar ready { url: 'http://127.0.0.1:3855' }` (sidecar
pid 190157, parent `/init`, plain `serve` on previously-used DB path);
the shared background service was stopped with a stale registration
(pid 176719 dead, `opencode service status` = stopped). In a Desktop
WSL session the provider therefore loads in the sidecar, where loopback
discovery cannot match (no live registration, or a foreign PID after
`service start`) and correctly falls back to the untagged plugin
surface - so Desktop, subscribed to the sidecar, gets no live
`form.created` and the grace cancels the form. Isolated replication
(two servers, one DB, real serve binaries):
`form-visibility.test.ts` "two-server topology (#49269)" proves the
session crosses via the shared database while `form.created` and the
form itself never reach the other process (forms are process-local;
the sidecar cannot even list the form). **Workaround (manual, user
side):** start the shared service in WSL (`opencode service start`,
or open the WSL TUI which manages it), then in Desktop add it as a
*custom server* at the `service status` URL (49374; password from
`service.json`, entered only in the Desktop UI) instead of the managed
WSL integration. Provider then loads in the shared process, PID
matches registration, loopback forms are tagged and render live -
the embedded-TUI proof is the same topology. Desktop-side live
rendering under this configuration remains a user-verifiable step;
until then it is recorded as unverified, not claimed.

### Revised release assessment (post-F13)

**GO** stands with the mitigation. Elicitation remains advertised and
functional; the residual gap is upstream live-push tagging, documented
for users in `docs/troubleshooting.md`.

**Loopback follow-up (2026-12-13, PVLPM comparison).** Re-examined
against PVLPM/opencode-vibe-agent, whose bridge creates forms over the
local service HTTP API (`Service.discover()` + `Service.headers()` +
PID-verified `server.info()`), not the plugin ctx API. Versions
verified independently: WSL serve binary 2.5.1; Windows Desktop
bundled CLI (`resources/opencode-cli.version`) also 2.5.1 - so the
location-tagging fixes are present in both, but only on the HTTP
creation path. Adopted the loopback surface as primary
(`src/form-service.ts`, `@opencode/client` 2.5.1): on registered-service
topologies (embedded TUI backend, desktop-managed service,
`serve --service`) plugin-created forms now carry the location tag and
render **live** - proven end-to-end in the embedded TUI (fake-agent
elicitation mid-turn -> dock appears -> Enter answers -> turn resumes
with the answer). On a plain `opencode serve` (no registration; the
manual 33087-style serve) discovery finds no matching service and the
bridge falls back to the plugin surface with the 120 s unseen grace,
exactly as before. `elicitationTransport` selects the surface
explicitly. Desktop GUI live rendering under loopback remains
user-verifiable (same serve/subscription model as the proven embedded
TUI; not agent-driven).

**Status of the preferred behaviour, precisely:** steps 1, 3, 4 and 5
(form created under the correct session; select/custom answer; answer
returns through ACP elicitation; Vibe resumes) are proven end-to-end,
including an interactive pty-TUI answer by keystroke and a
switch-away-and-back reconnect test (pending form does not render on
the other session, re-renders on return, Enter answers it). Step 2 -
the form *appearing live* in an already-open client - is **blocked
upstream** on OpenCode 2.5.1: plugin-created `form.created` events lack
the location tag location-scoped subscribers require (proven in the
real TUI; HTTP-created forms prove the rendering path itself works).
**Manual observations (user, OpenCode 2.5.1):** Windows OpenCode
Desktop connected to the WSL serve showed no live question dock, and
the WSL TUI likewise showed none - the live-display limitation affects
both tested clients. Reopening/hydration rendering was verified only
in the TUI; Desktop reopening was not separately verified and is not
claimed here. Until OpenCode tags plugin-published form events,
hydration rendering plus the 120 s grace-cancel chat fallback is the
shipped behaviour; the pinned live-push gap test will fail when
upstream fixes the tagging.

**Cancellation behaviour (follow-up investigation).** In a manual
Desktop test the model called `ui.ask_user_question` once; the tool
returned `{"answers": [], "cancelled": true}` (consistent with the
120 s unseen grace expiring on the invisible form; that turn ran
2 m 11 s), yet the assistant then claimed it was waiting for an
answer. Root cause: ACP decline/cancel responses carry no content
channel (accept-only), and Vibe maps elicitation cancel to a denied
tool result (`agent.py` cancel-denies mapping), so nothing in the
result instructs the model to restate the question or forbids a
"waiting" claim. Correction: the provider seed header now carries
explicit fallback guidance (`ELICITATION_FALLBACK_GUIDANCE` in
`src/prompt.ts`): on cancelled/declined with no answers, never claim
to be waiting - restate the question as ordinary chat text. Semantics
by path, unchanged: answered -> accept with values; user-dismissed or
abort/overall-timeout -> cancel; unseen-grace expiry -> form cancelled
host-side + cancel; form creation unavailable/gone -> decline. This is
prompt-level guidance - model compliance cannot be guaranteed by the
provider, and no orphaned forms or ACP requests remain on any path
(unit + e2e covered).

**Final status (2026-12-13, F13 consolidated commit).** Implemented
and committed as one dedicated F13 change: PID-verified loopback
primary (`src/form-service.ts`), plugin-surface fallback with the
120 s unseen grace, chat-fallback seed guidance, and the tested
bridged `question` fallback (bridge off by default). Re-verified
2026-12-13: provider unit 192/192; real-server form-visibility 8/8,
elicitation-e2e 4/4 (incl. loopback form live in the embedded TUI
answered by Enter, grace expiry resuming in chat, no orphaned form),
loading 1/1, provider fake-agent integration 12/12; root unit
256/256 and integration 49/49; build/typecheck/lint clean,
`audit:mandate` clean, packed smoke PASS. **Preserved limitation:
Windows Desktop connected through the WSL-managed sidecar server
does not receive live form delivery** (two-server topology pin,
upstream #49269); the plugin fallback + grace-cancel chat path
carries those sessions by design and is not claimed fixed. The
shared-service + Desktop custom-server configuration remains the
documented remedy, with Desktop-side live rendering recorded as
unverified until observed by the user.

## Phase C verification - N4/N6/N7/N9/N10 (2026-12-13, resolved/deferred items noted)

Recorded from the PVLPM comparison research Phase C (archived at tag
`archive/process-docs-pre-v0.2.0`). Each item
was reproduced or investigated before correction; results below are
the executed evidence (no live model prompts used).

- **N4 forks/reverts - Verified after correction.** Reproduced red:
  `through(user)` collapsed to `before(user)` (boundary type was
  discarded), revert targeted the last retained entry (real
  `_rewind/to` drops the named entry - our fake implemented the
  opposite and masked it), and `session.forked` names the child
  session our handler never resolved. After the fix: 6 new boundary
  unit cases (through/before user+assistant, revert user+assistant,
  parent->child adoption) and wire e2e (through fork at journal-0,
  rewind at journal-1) pass. Packed-entry before-edges fall back to
  seeded restart by design.
- **N6 withdrawn steers - Verified.** Bounded per-turn steer-id set;
  withdrawal before acceptance suppresses the cancel (unit), one of
  two steers withdrawn still fires, 17th steer beyond cap 16 never
  recorded. Existing accepted-turn immediate steer unchanged.
- **N7 elicitation handshake - Verified.** Finite-code refusal on a
  live connection retries once without elicitation; refusal that ends
  the connection surfaces the typed replacement signal and the facade
  replaces the child only after confirmed teardown; transport death
  (no code) never retries and normalizes to `ConnectionClosedError`.
  5 in-process unit cases + 3 facade subprocess cases (fake-agent
  `init-refuse-elicitation`, `init-refuse-elicitation-close`,
  `init-crash`). One-retry limit pinned.
- **N9 cacheRead - Verified no-op.** PVLPM's shipped conversion is
  identical to ours; their 0.4.2 meter fix was the `noCache`
  computation already ported in R7. No host-contract evidence supports
  emitting `cacheRead: 0`; behavior pinned by 6 new tests
  (absent/zero/positive/above-input/unknown-input/bracket paths).
- **N10 profile switch + retrying - Verified.** Unsolicited
  `config_option_update` drops pin + allowance check (next turn
  re-writes model - wire-proven count 2). `_session/retrying`
  surfaces one sanitized, capped line mid-turn (control char stripped,
  400-char detail bounded); suppressed for other sessions / no live
  turn (unit) and by the recovering/parked guards (same early return;
  park/recovery choreography not separately exercised).

Gates for the phase: root unit 256/256, root integration 49/49
(prompt-idle flake from the pre-Phase-B run did not recur), provider
unit 192/192, provider integration 25/25 including real-server
loading, build/typecheck/lint clean, `audit:mandate` clean (111
files). Remaining Phase C-adjacent limitations: win32 orphan
containment (expected-failure assertion in CI), live-runtime fork
verification (manual session only, by mandate).

## Consolidation verification - D4 reconciliation + flake fix (2026-12-13)

- **D4:** re-checked against `docs/qa/phase3-d4-live-verification.md`
  and roadmap sec. 10. The four 2026-12-12 isolated-instance checks
  map 1:1 onto the original R15/D4 points (continuation shape;
  context-hook wake; inbox-id == carrying message id by direct
  same-run comparison; permission.asked source). Earlier
  post-R19 prose in the PVLPM comparison report and
  `docs/vibe-provider.md` that restated D4 as pending was outdated
  and has been corrected; the underlying evidence was never in
  doubt and this report's R15 "Verified live (D4)" status stands.
  Default-off is an owner decision, not a verification gap. F13
  (elicitation delivery, sec. 14 above) remains a separate record.
- **prompt-idle-timeout flake:** test-only rescale (4 s fixed
  timeout vs ~6 s stream; production timeouts untouched). Passed
  alone, under 3x concurrency, and in the full parallel root
  integration suite (49/49).
- **Final gates:** root build/typecheck/lint clean, audit clean
  (111 files), root unit 256/256, root integration 49/49; provider
  build/typecheck clean, provider unit 192/192, provider
  integration 25/25 incl. real-server loading; packed smoke PASS.
  F13-vs-phase commit separability proven in a scratch clone;
  no commits created pending authorization.
