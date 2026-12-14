# PVLPM/opencode-vibe-agent vs. opencode-acp-client - technical comparison

Research date: 2026-12-13. Research only: no source, configuration,
dependency or test files were modified for this report, and nothing was
committed. Pre-existing working-tree changes in this repository were
preserved untouched.

## 0. Scope, method, and evidence status

Versions compared (verified, not taken from review prose):

- PVLPM: `github.com/PVLPM/opencode-vibe-agent` at `52f4a7c`
  ("Merge pull request #47 from PVLPM/release/0.4.2"), package version
  0.4.2. A `git fetch` against origin on 2026-12-13 showed
  `origin/main == 52f4a7c`, so the local reference clone at
  `/tmp/opencode/pvlpm-ref` is current upstream. PVLPM 0.4.2 is dated
  2026-12-09 in its `CHANGELOG.md`.
- Ours: this repository at HEAD `d1d8fee` ("fix: prompt inactivity
  timeout for long streaming turns (F12)") **plus the uncommitted
  working tree** (F13 elicitation loopback transport: new
  `opencode-vibe-provider/src/form-service.ts`, three new test files,
  modified `forms.ts`/`index.ts`/`prompt.ts`/`settings.ts`, fake-agent
  `elicit` scenario). Where a feature exists only in the working tree,
  this report says so. Commit `d1d8fee` alone does not contain F13.

Relationship to prior work: `docs/implementation-roadmap.md` already
ported PVLPM behavior R1-R18 (Phases 0-3, 2026-12-11/12) and R19 removed
the Ink TUI and delegate plugin. This report therefore does **not**
re-derive R1-R18. It answers the narrower post-R19 question: against
current PVLPM 0.4.2 source, what remains different, what is worth
adopting now, and what we deliberately do better. Recommendations are
numbered N1... in section 6 and cross-reference R-numbers where the
prior decision still governs.

Evidence labels used throughout:

- **Verified** - read in source at the cited path in this pass.
- **Recorded** - stated in project docs/test-gate records (roadmap,
  vibe-provider.md) and consistent with source spot-checks, but not
  re-executed here.
- **Assumption** - plausible but not verified against a live host;
  flagged for a measurement before implementation.

Sizes (Verified, `wc -l` this pass): PVLPM `src/` 15,077 lines,
`test/` 21,164 lines (44 test files plus 4 fake-agent fixtures and
6 harness libraries). Ours:
`src/` + `opencode-vibe-provider/src/` 17,439 lines, tests 18,618 lines
(root: 22 test files; provider: 28 test files including the uncommitted
F13 suites). Recorded gate counts at F12/F13 time: root 245 unit + 46
integration, provider 182 including real-server loading
(`docs/implementation-roadmap.md` sections 13-14).

## 1. Executive summary

The headline finding is convergence, not divergence. R1-R18 already
adapted the core of PVLPM's provider design into our provider package,
under our own mandates: persistent per-OpenCode-session Vibe sessions
with fingerprint lineage and inflight/replay recovery, durable bounded
rows, catalogue-cached discovery with models.dev output limits,
occupancy usage reconstruction, cost tracking, the billing gate,
elicitation forms, the host-tools bridge with parks/wakes/steer,
native fork/rewind with catch-up, a prestart spare, generation routing
across reloads, a Symbol.for process-global router, secure settings
split, and the deterministic compaction/title hooks. File names in
`opencode-vibe-provider/src/` (`bridge.ts`, `billing.ts`,
`compaction.ts`, `cost.ts`, `elicitation.ts`, `forms.ts`,
`instructions.ts`, `limits.ts`, `notify.ts`, `prompt.ts`,
`router.ts`, `sessions.ts`, `settings.ts`, `title.ts`, `usage.ts`)
mirror PVLPM's modules because the adaptation was deliberate; each such
file carries an "adapted from PVLPM/opencode-vibe-agent (MIT)" header
and the package `NOTICE` lists them (Verified). PVLPM remains the
reference implementation we mine; we are not a rewrite of it.

What is genuinely left on the table is a short, specific list, not an
architecture gap:

1. **Small host-hook and boundary semantics we have not adopted**:
   the host retry veto (no host replay of a Vibe turn), the fork
   `_meta.messageId` wire field, before/through fork-boundary
   semantics for assistant-message boundaries, and withdrawn-steer
   tracking (N1, N2, N4, N6 in section 6).
2. **Persistence and process robustness details**: our session store
   writes a fixed-name `.tmp` file, so two OpenCode processes saving
   concurrently can interleave through each other's temp file (N3);
   PVLPM avoids the class entirely with host SQLite storage, which our
   promise-flavor plugin context cannot reach today (Verified against
   installed `@opencode/plugin` 2.5.1 types).
3. **Handshake-refusal refinement**: both clients retry `initialize`
   without elicitation, but PVLPM distinguishes a JSON-RPC refusal
   from transport death and replaces the child after confirmed
   teardown; ours retries once on the same connection for any error
   (N7).
4. **Bridge interpreter resolution**: PVLPM canonically resolves the
   `node` that will run `bridge.mjs` and never falls back to the host
   executable; ours passes the literal string `"node"` to Vibe's
   spawn (N5).
5. **Surfaces we deferred**: TUI toasts + cost footer and the desktop
   GUI bundle (R18 deferral, N12), `/vibe-<name>` commands (N13), the
   bundled host-tools skill (N16), Vibe approval-mode publishing
   (N14), and wiring the bridge's automatic mode that already exists
   in our sessions code but is unreachable from plugin wiring (N15).
6. **Release engineering**: a Windows CI leg and a packed-artifact
   smoke test (N11). Our CI is ubuntu-only; PVLPM verifies on both
   platforms because its Windows containment path needs it.

Where we are already stronger, and should stay that way (section 5):
the layered, reusable ACP core with a standalone `--check` CLI and a
jailed fs/terminal client surface; Node/npm-only portability with
compiled `dist/` artifacts and a dependency allowlist enforced by
`audit:mandate`; fail-closed security mandates (no credential reads
beyond the single audited billing file, no shell strings, bounded
everything); a prompt inactivity timeout PVLPM does not have (PVLPM
imposes no request timeout at all - Verified in its `request()`);
explicit, file-only, off-by-default host-tools enablement instead of
PVLPM's on-by-default automatic bridge; and config-dir persistence
that survives plugin-id and host changes (PVLPM 0.4.0 orphaned its
0.3.x storage rows when the plugin id changed - its own changelog).

The single largest architectural fork is not a feature: PVLPM is
authored against OpenCode's **Effect** plugin API (`effect` 4.1.0
runtime dependency, Bun-first tooling, ships TypeScript source) while
ours targets the promise API on Node >= 20 with compiled output. That
fork buys PVLPM interruptible permission asserts as fibers and scoped
disposal; it costs Bun/Effect coupling we must not import under our
mandates. Section 7 recommends stealing specific behaviors (N1, N6)
rather than the framework.

Bottom line: adopt N1, N2, N3 promptly (small, verified, low-risk),
schedule N4-N11 and N13 as ordinary improvements, treat N12 and
N14-N16 as one deliberate "surfaces and bridge default" decision
(the four D4 live-verification points passed on 2026-12-12 for
explicit-list bridge mode - `docs/qa/phase3-d4-live-verification.md`;
bridge default-off is a recorded owner decision, and N15's `"auto"`
wiring is a separate decision because D4 did not exercise auto
advertisement live; approval modes need their own decision
record), and do not adopt Effect, Bun-FFI Job Objects,
source-shipping, or automatic approval (section 7). Correction
2026-12-13 (consolidation): an earlier draft of this report
restated D4 as still pending; that was wrong - see the
consolidation record after the implementation record below.

## 2. Architecture comparison

### 2.1 Shape of each system

**PVLPM (Verified: `package.json`, `src/` tree).** One npm package,
`opencode-vibe-agent`, shipping TypeScript source directly
(`exports`: `./src/plugin.ts`, `./tui`: `./src/tui.ts`,
`./gui-experimental`: `./src/gui-experimental.cjs`). No build step;
the host's Bun plugin loader executes the source. Runtime
dependencies: `@agentclientprotocol/sdk ^2.12.0`, `@opencode/client`
2.4.2, `@opencode/plugin` 2.4.2, `@opencode/schema` 2.4.2, and
`effect` 4.1.0 - all pinned exact except the SDK. Tooling is
Bun-canonical (`packageManager: bun@1.3.14`, `bun test`, `bunfig.toml`,
oxlint with vendored custom rules under `tools/oxlint/`, jscpd
duplication gate). Source layout: `src/plugin.ts` (1,447 lines,
Effect entry), `src/acp/` (client, sessions, bridge, compaction,
elicitation, forms, permission), `src/model/` (prompt conversion,
cost/pricing/limits, language model), `src/runtime/` (process with
Windows Job Objects via `bun:ffi`, binary location, generation
router), plus `tui.ts` (350 lines), `gui-experimental.cjs` (224),
`skill.ts`, `log.ts`, `notify.ts`/`notices.ts`, `temp.ts`,
`config.ts`, `settings.ts`. Tests: `bun test`, 44 test files, including
process-level fixtures (`test/fake/tree.ts` spawns a grandchild;
`hang.ts` ignores stdin; `idle.ts` exits on EOF) that prove tree
containment, plus `tools/acceptance/` live rigs that boot a real
OpenCode server against a real `vibe-acp`.

**Ours (Verified: root + provider `package.json`, source trees).**
Two packages. Root `opencode-acp-client` (0.1.1) is the shared ACP
core: `src/process/`, `src/acp/`, `src/session/`, `src/state/`,
`src/permissions/`, `src/config/`, `src/logging/`, the Ink-free facade
`src/vibe/index.ts` (`createVibeAgent`, `VibeAgent`,
`installReapOnlyGuard`, exported as `opencode-acp-client/vibe`), and
the headless diagnostic CLI (`src/cli/`, `--check`). It compiles to
`dist/` (`tsc -p tsconfig.build.json`), Node >= 20, ESM/NodeNext,
dependencies limited by audit allowlist to `@agentclientprotocol/sdk
^2.9.1`, `zod`, `diff`. The provider `opencode-vibe-provider` (0.1.1,
private) consumes the facade via `file:..`, depends on
`@opencode/client` 2.5.1 (exact) and `@opencode/plugin ^2.0.0`
(promise flavor - Verified: no `effect` import in provider sources;
`ctx.session.hook`/`ctx.aisdk.hook` promise registrations in
`index.ts`), compiles to `dist/` plus `scripts/copy-bridge.mjs`.
Provider `src/sessions.ts` is 2,303 lines - the largest file in our
tree (PVLPM's corresponding `acp/sessions.ts` is 5,488 lines, 35% of
their `src/`) - carrying registry, lineage, recovery, bridge parks,
fork/rewind, spare and billing gate coordination in one class
(`SessionRegistry`), where PVLPM distributes the same duties across
`plugin.ts` (1,447 lines), `acp/sessions.ts` and `acp/client.ts`
(716 lines) with Effect fibers. Tests: vitest, fake ACP agent
(`tests/fake-agent/fake-agent.mjs`, scenario-driven) for every protocol
path, real-server loading suite, ESLint mandate rules plus
`scripts/audit-mandate.mjs` (281 lines) enforcing the dependency
allowlist, the single-file billing exception and the bridge
`node:net`/`listen()` exception.

### 2.2 Side-by-side

| Dimension | PVLPM 0.4.2 | Ours (HEAD + WT) |
|---|---|---|
| Packages | 1 (plugin only) | 2 (core+CLI, provider) |
| Runtime | Bun host executes TS source; `bun:ffi` available | Node >= 20 everywhere; compiled `dist/` |
| Host API | Effect flavor (`@opencode/plugin/effect`), fibers for permission asserts | Promise flavor (`ctx.session.hook`, `ctx.aisdk.hook`) |
| Host version | `@opencode/*` 2.4.2 exact | client 2.5.1 exact, plugin ^2.0.0 (installed 2.5.1) |
| ACP SDK | `^2.12.0` | `^2.9.1` |
| Extra runtime deps | `effect` 4.1.0 | `zod`, `diff` (core only) |
| Process containment | Windows Job Object (kill-on-close), refuses child if uncontainable; POSIX process groups; `containment:"taskkill"` opt-in | POSIX detached groups; Windows `taskkill /T /F`; reap-only `process.on("exit")` guard in plugin |
| Persistence | Host `ctx.storage` (SQLite, plugin-id namespaced) | Config-dir JSON files (sessions 50 rows, catalogue 6 h, attachments content-addressed), atomic tmp+rename, merge-on-save |
| Provider surfaces | Server + TUI toasts/cost footer + experimental GUI bundle | Server only; cost/notices via RPC + stderr + log file |
| Bridge default | On: automatic tool list from call options minus native duplicates | Off: explicit file-only `hostTools` name list (D4) |
| Bridge auto mode | The default path | Implemented in `advertisedToolsFor` (`sessions.ts:694-722`) but unreachable: `index.ts:219` enables the bridge only for a non-empty explicit array (Verified) |
| Live verification | `tools/acceptance/` rigs drive real prompts (operator-run) | Prohibited for automation by mandate; manual interactive sessions only |
| CI | ubuntu + windows matrix; docs-only skip; staged-publish workflow | ubuntu only; pack-content assertions inline |
| Lint | oxlint + vendored anti-slop rules + jscpd baseline | ESLint security mandates + `audit:mandate` script |

### 2.3 Architectural assessment

PVLPM is a **single-purpose, host-coupled** system: every layer assumes
OpenCode's Effect plugin API, Bun's loader and FFI, host storage, and
Vibe-specific wire extensions (`_identity/read`, `_account/read`,
`_rewind/to` live in its `acp/client.ts`). That coupling is what makes
its fibers, scoped disposal and Job Objects possible, and it is also
why none of those mechanisms can be lifted into our tree without
changing our runtime contract.

Ours is a **layered, reusable** system: generic `core`/`process`/
`acp`/`session`/`state`/`permissions` modules with enforced import
direction (nothing reachable from `src/vibe/` imports `cli`; BFS test
`tests/unit/vibe-imports.test.ts` - Recorded), a Vibe facade on top,
and two consumers. The cost of layering is visible in
`sessions.ts` concentration and in a few places where the promise API
gives us less than Effect fibers would (interruptible permission
asserts are approximated with `AbortSignal` in
`permission-bridge.ts` - Verified). The benefit is that the ACP core,
process lifecycle, state reducer and fake-agent rig are agent-agnostic
assets (section 9), and that the provider runs identically under
Node-only hosts, packaged binaries and WSL/Desktop topologies that
defeated plugin-surface assumptions during F13.

Neither architecture dominates; they optimize for different
constraints. The rest of this report compares capabilities within
that understanding.

## 3. Feature comparison matrix

Verdicts: **Equivalent** = adapted (R1-R18) with no material behavior
gap found; **PVLPM** = PVLPM stronger today; **Ours** = ours stronger;
**Deliberate** = intentional divergence under a recorded decision.
Every row was spot-verified in source this pass unless marked
Recorded/Assumption.

| # | Capability | PVLPM | Ours | Verdict |
|---|---|---|---|---|
| 1 | Packaging / install | TS source shipped; Bun loader executes it; no build | Compiled `dist/`; npm; Node >= 20; root `bin` + provider plugin | Deliberate (portability) |
| 2 | ACP process spawn | `Bun.spawn` via runtime/process + Job Object assignment before first stdin byte | `spawn` argv array, `shell:false`, detached posix groups, env allowlist (`src/process/`) | Ours on portability; PVLPM on Windows containment (row 3) |
| 3 | Tree containment / orphan-proof kill | Job Object `KILL_ON_JOB_CLOSE`; child refused if uncontainable; `containment:"taskkill"` opt-in with stated risks (ARCH sec. 3.5) | Process-group signal (posix) / `taskkill /T /F` (win32); reap-only exit guard; tree fixtures via fake agent, no Job Object | PVLPM (Windows); equivalent POSIX |
| 4 | Handshake + capability ledger | `initialize` with elicitation-only caps; runtime caps parsed (`capabilitiesOf`) | `initialize` v1 gate, ledger (`CapabilityLedger`), fs/terminal caps only when handlers exist (core CLI) | Equivalent |
| 5 | Elicitation-refusal handshake retry | Finite-code refusal check; same-child retry if connection alive; child replacement after confirmed teardown if refusal ended connection (`client.ts:346-443`) | One same-connection retry dropping elicitation for any error (`src/acp/client.ts:306-318`) | PVLPM (detail) - N7 |
| 6 | Session new/load/fork/rewind/close | All in `acp/client.ts`; fork sends `messageId` top-level **and** in `_meta` (their comment: Vibe's router drops unknown top-level fields); whole-session fork when no messageId | Facade + manager (`src/session/manager.ts:518` fork requires message id, sent top-level only; `rewindTo`, gated `session/close`) | PVLPM wire detail - N2; whole-session fork - minor |
| 7 | session/resume, session/delete, set_session_mode | Absent (client method list has none) | Absent (no matches in `src/`; compat doc rows confirm) | Equal gap |
| 8 | Persistent session + incremental delivery | One child + Vibe session per OpenCode session; fingerprint lineage; seed once, deliver new user msgs | Same (Tier 2, `sessions.ts`; count + SHA-256 fingerprints) | Equivalent |
| 9 | Inflight recovery | Marker before dispatch; stale-turn cancel+resend bounded backoff; replay-proven recovery, positive-only | Same (R11; `store.ts` InflightRecord, replay count+tail proof) | Equivalent |
| 10 | Durable rows | Host `ctx.storage` rows + inflight + wakes committed (plugin.ts:229) | `vibe-agent-sessions.json`, 50 rows, ids/hashes only, merge-on-save (F3), atomic rename | PVLPM multi-process atomicity; Ours portability across plugin ids - N3 interim |
| 11 | Compaction | Host `compaction` hook (deterministic, carries prior summary) + `/compact` mirror at checkpoint turn; Vibe->host direction documented out of reach | Same (R16-era; `compaction.ts`, checkpoint `<conversation-checkpoint>` handling in sessions) | Equivalent |
| 12 | Streaming parts | text/reasoning/tool parts once each; plan -> `todowrite`; usage parts | Same (R6; `stream.ts`) | Equivalent |
| 13 | Usage occupancy | Bracket reconstruction vs `used`; lower-bound fallback; absent cache-read = known zero (0.4.2 fix, `model/convert.ts:298`) | Same reconstruction (R7, `usage.ts`); `usageOf` computes `noCache` from `cached ?? 0` but leaves `cacheRead: counts.cached` undefined when absent (`usage.ts:140`) | PVLPM (one-field detail) - N9 verify |
| 14 | Spend / cost | `usage_update.cost` wins, else models.dev reconstruction; shown in TUI footer `Vibe ~$x`; persisted `{usd, reading}` | Same accounting (R18, `cost.ts`); RPC `cost` + log only; **no TUI footer** (deferred) | PVLPM surface - N12 |
| 15 | Model discovery | Throwaway session, no prompt; catalogue `max_context_length`; outputs from host models.dev `mistral` record; CATALOG_VERSION cache in host storage; scratch-dir hygiene (`temp.ts`) | Same shape (R8); 6 h file cache keyed by binary+version; outputs from host `mistral` record (`publish.ts`); reads catalogue + managed-config `[[models]]` fields only | Equivalent; PVLPM scratch hygiene N/A-ish (we spawn no scratch dirs) |
| 16 | Thinking levels | `_meta.thinking_levels` preferred; read-back probing only for levels not advertised; `Default`=no variant unless `thinking`/`thinkingByModel` file keys; `null` publishes none | Same (R3/R8/R10; F11 revision: snapshot confirmation replaced by ack+advertised-choice validation for `thought_level`) | Equivalent |
| 17 | Approval mode publishing | Per-model `mode` option: ask/accept-edits/smart-approve/auto-approve (`config.ts:100`, ARCH sec. 4.4) | No `mode` publishing; `setConfigOption` plumbing exists (model/thinking), mode never set (Verified grep) | PVLPM - N14 (mandate-gated) |
| 18 | Permission relay | `ctx.permission.assert` (Effect fiber, interruptible); verified action map (write_file/edit->edit, bash/process.start->shell, grep->grep, web_fetch->webfetch, read_file->read, outside_directory->external_directory, else `vibe`+tool resource); never `save`, never session/permanent grant | Promise `assert` with `AbortSignal`; mapped kinds read/edit/execute assert with `save:[]` one-time; unmapped denied without asking (`permission-bridge.ts`) | Equivalent policy; PVLPM mapping breadth + interruptibility |
| 19 | Host-tools bridge enablement | **On by default**, automatic: host tools from call options minus closed native set; explicit array = allowlist; `[]`/`null` = off (ARCH sec. 4.6) | **Off by default**: file-only explicit name list only (D4 decision; the four D4 live points passed 2026-12-12 for this explicit-list mode); automatic branch exists in `advertisedToolsFor` but unreachable from wiring (`index.ts`) | Deliberate - N15 needs the owner's default-on decision; D4 live evidence exists (auto mode not live-exercised) |
| 20 | Bridge endpoint + auth | Random pipe/socket; `sun_path` 103-byte handling + `/tmp` 0700 fallback; stale-endpoint sweep by liveness (<=200 probes); HMAC token in env only; hello session binding | Same design (R15): named pipe / `/tmp/vibe-agent-<name>` 0700 dir, `sweepStaleEndpoints`, HMAC token env-only (`bridge.ts`) | Equivalent (adapted) |
| 21 | Park / continuation / wakes / steer | One park per turn; continuation = last `role:"tool"` message carrying injected id; late result discarded `abandoned`; wakes via `context` hook `providerOptions`; steer on `delivery:"steer"` incl. withdrawn-steer forgetting (ARCH sec. 3.5/sec. 3.9) | Same park/wake design (R15); wake ids persisted + replay-refused; steer via inbox events; **no withdrawn-steer tracking** (`pendingSteer` is a boolean, `sessions.ts:923`) | PVLPM (steer detail) - N6 |
| 22 | Elicitation forms | Discovered local service forms (`forms.ts`: `server.info().pid === process.pid` proof, 3 attempts, poll + event subscription, 30 min bound); no service -> capability never advertised, `question` stays bridged; `question` dropped in auto mode when elicitation advertised | Loopback HTTP form service preferred (F13 WT, `form-service.ts`, same PID proof; location-tagged live push) + plugin-surface fallback with 120 s unseen-grace cancel + bridged `question` fallback tested | Equivalent transport (adopted); Ours fallback depth (grace + plugin surface) - see note (a) |
| 23 | Images | Capability-gated; accepted types; lineage hash includes image hashes; unsupported type labeled `not sent: unsupported type` (0.4.2) | Same (R13; `attachments.ts` content-addressed store, <=10 MiB, <=8/prompt, refusal on missing payload; same not-sent label `prompt.ts:234`) | Equivalent |
| 24 | Prompt timeout policy | **None**: `request()` is a bare SDK call (`acp/client.ts:602`); a stalled turn hangs until host abort | Fixed timeout for control requests; **inactivity** window for `session/prompt` (300 s default, resets on session activity; cancel + poison on expiry) - F12 | Ours |
| 25 | Idle retirement + prestart spare | Spare per location (`prestart:false` opts out); spare retires on same idle clock (0.4.1 fix); default idle 5 min (`idleTimeout` minutes) | Spare per activation rides session idle clock (R17, no opt-out key); default 15 min (`idleTimeoutMinutes` - different key name/units) | Equivalent mechanics; defaults/names/opt-out differ - N8 |
| 26 | Title bridge | `title` hook deterministic fallback; `SessionTitle.result`; adopt Vibe title only while plugin-owned; carries owned titles through publish window (0.4.2) | Same (R2, `title.ts` + registry claim/adopt); user rename never overwritten | Equivalent (verify publish-window carry - minor) |
| 27 | Host retry veto | `ctx.session.hook("retry", vetRetry)` sets `retry:false`; a Vibe turn is never host-replayed (ARCH sec. 3.5/sec. 5) | **Not registered** (Verified grep: no retry hook in provider). Hook type exists in installed 2.5.1 `effect/session.d.ts:139-213` | PVLPM - N1 |
| 28 | Vibe slash commands | `/vibe-usage`, `/vibe-mcp`, `/vibe-reload`, `/vibe-log` registered via command domain; submits `/<name> args` as prompt (`config.ts:117`, `plugin.ts:1076`) | Not registered; system note does not mention Vibe commands (Verified grep) | PVLPM - N13 |
| 29 | Bundled skill | `skills/vibe-agent-host-tools/SKILL.md` registered in-process via `ctx.skill.transform`; nothing written to user skill folders (`skill.ts`) | No skill registration; host-tool guidance rides system note + tool steers (`instructions.ts`, `TOOL_STEERS`) | PVLPM - N16 (bridge-on only value) |
| 30 | Notices / diagnostics surfaces | Server decides; log file + RPC replay; TUI toasts (live + `pending` on start); GUI bundle toasts/system notifications (`notices.ts`, `tui.ts`, `gui-experimental.cjs`) | Notifier: stderr first, bounded log file, RPC `pending` replay (R18); **no TUI/GUI surface** | PVLPM - N12 |
| 31 | Logging / redaction | Own log file w/ pid; `sanitize()` bounded reasons incl. throwing getters (ARCH sec. 3.7) | File-only core logger + provider log; redactor with combined-pattern gate + cache (core); provider notices bounded 256 | Equivalent-ish; PVLPM hostile-error rendering detail |
| 32 | Settings security split | `vibe-agent.json` file-only keys (`allowPayg`, `containment`, thinking keys decided in settings.ts); plugin-option twins ignored with warnings | Same split (R10): file-only `containment`/`allowPayg`/`thinking`/`thinkingByModel`/`hostTools`; plugin-option copies refused with warning naming the file. `containment` decoded+reserved, no effect | Equivalent (+ our key is inert - PVLPM `containment:"taskkill"` is live) |
| 33 | Billing gate | `_identity/read`+`_account/read` fail-closed; PAYG follows account (`allowPayg` default **true**); post-turn re-read from serving child; once-per-period notice keyed by `resetAt`; expired-reset re-read before refusal; `-31001` translation distinguishing rate-limit sentence | Same mechanics (R12/D2) but `allowPayg` default **false** (refuse at >=100% unless file opts in): gate pre-first-prompt + after model change; post-turn re-read (`sessions.ts:2027`); reset-passed re-read (`:2011`); literal-boolean `paygEnabled` required; single-file audit confinement | Equivalent mechanics; Deliberate safer default |
| 34 | Standalone CLI / reusable core | None - plugin only | `--check` diagnostic CLI (handshake only, never prompts); generic ACP core + facade reusable by other hosts | Ours |
| 35 | fs/terminal client caps | Never advertised in provider (Vibe native tools only) | Provider: same. Core CLI/facade: jailed handlers (`path-guard.ts`, `terminal.ts` 256 KiB caps) for standalone use | Ours (core) / equal (provider) |
| 36 | Reload routing | `Symbol.for("opencode.vibe-agent.generations")` process map (`runtime/router.ts`) | `Symbol.for("opencode-acp-client.vibe-generations")` (`router.ts`, R9) | Equivalent (adapted) |
| 37 | Test rigs | `bun test`; fake ACP agent + tree/hang/idle process fixtures; hostile-error corpora; live acceptance rigs | vitest; scenario fake agent (incl. `prompt-stall`, `elicit`, diff storm); real-server loading suite; **no grandchild-tree fixture** | PVLPM (process-tree proof) - ties to N11/section 6 note |
| 38 | CI / release | ubuntu+windows; docs-skip; pack/verify/smoke scripts; staged npm publish (manual, OIDC) | ubuntu; inline pack-content greps; no publish workflow (provider private) | PVLPM - N11 |

Notes on rows that need prose:

(a) **Elicitation (row 22).** PVLPM creates forms through the
discovered local OpenCode **service** API (`forms.ts`: PID-equality
proof against `server.info()`, poll + event subscription, 30-minute
bound; no matching service -> elicitation never advertised and the
bridged `question` tool carries instead). Our HEAD instead used the
plugin `ctx.session.form` surface, and our F13 investigation proved
plugin-created `form.created` events carry no `location` tag and
therefore never live-render in attached GUI/TUI clients (upstream
gap, recorded in roadmap section 14 with real-server and pty-TUI
evidence). The working-tree fix adopts PVLPM's transport shape -
PID-verified loopback service forms whose events are tagged
(`form-service.ts`) - and adds what PVLPM does not have: a
plugin-surface fallback for hosts with no matching service, a
120-second unseen-grace cancel that restates the question in chat
instead of hanging for the 30-minute bound, and a tested bridged
`question` path independent of elicitation. Credit split: transport
and PID discipline from PVLPM; fallback depth and grace from F13.
Topology caveat (Recorded, roadmap sec. 14): in Desktop-managed WSL the
provider loads in a sidecar process whose PID never matches the
shared service registration, so loopback refuses by design and the
plugin fallback + grace applies; the documented remedy is connecting
Desktop to the shared service, not provider code.

(b) **Fork boundaries (rows 6/8).** PVLPM's `ForkBoundary {type:
"before"|"through", messageID}` plus per-message `ContextPlace
{user, before}` (ARCH sec. 3.4, fixed in 0.4.1) encode *which side* of an
answer message a cut keeps, because OpenCode names forks by the newest
message - normally the assistant answer ending a turn. Our
`userCutFor` (`sessions.ts:942-952`) returns a single number - user
messages strictly before the boundary id - and `applyFork`/
`applyRevert` carry no before/through distinction. For an assistant
boundary our cut equals PVLPM's "users before it", which matches
their `before` semantics but cannot express `through`. Whether the
host ever sends us a boundary where the distinction changes the
retained conversation is **Assumption** until reproduced with the
fake agent; the structural absence is Verified. Covered by N4
(the separate fork-wire `_meta` field is N2).

(c) **Usage cache-read (row 13).** PVLPM 0.4.2: absent
`cachedReadTokens` is a known zero so the host's non-cached input
(the whole prompt) is reportable. Ours: `usageOf` sets
`noCache = input - (cached ?? 0)` (so the meter's non-cached term is
the whole prompt - the same outcome) but emits `cacheRead: undefined`
rather than `0` (`usage.ts:135-141`). Whether OpenCode 2.5.1 treats
`cacheRead: undefined` + known `noCache` identically to `cacheRead: 0`
is **Assumption**; N9 says measure first, change second.

(d) **Defaults that differ for no recorded reason (rows 15/16/25).**
Idle retirement: PVLPM `idleTimeout` default 5 minutes; ours
`idleTimeoutMinutes` default 15. Setting name and default both
differ, so a user migrating configs between the plugins gets silent
behavior change. No decision record for 15 was found in the roadmap
(Recorded absence). N8 folds naming compatibility into the discovery
item; the 5-vs-15 default itself is harmless either way but should be
a recorded choice.
## 4. PVLPM's major advantages (verified deltas worth learning from)

1. **Windows containment proof.** A Job Object with kill-on-close,
   assigned before the first stdin byte and verified by accounting
   query, proves the whole tree dead - including grandchildren whose
   intermediate parent already exited, which pid-walking cannot see
   (`src/runtime/job.ts`, ARCH sec. 3.5). Their `test/fake/tree.ts`
   fixture (grandchild spawner + hang) proves it in CI on
   windows-latest. We have no equivalent proof; our win32 path is
   `taskkill /T` at kill time plus unit tests with simulated platform
   (AGENTS.md known gap). The mechanism itself is Bun-FFI-only and
   cannot be adopted as-is (section 7), but the *test fixture* and
   the honesty about pid-reuse risk can (N11).
2. **Fork fidelity details.** `_meta.messageId` on the wire (their
   comment: Vibe's router drops unknown top-level fields -
   `acp/client.ts:493-502`), whole-session fork when no boundary,
   before/through boundary semantics for assistant-message cuts, and
   fork-settle waiting for a live parent turn (ARCH sec. 3.4). We send
   top-level `messageId` only (`src/session/manager.ts:546-551`).
3. **Host retry veto.** One hook registration removes an entire
   double-send failure class against a persistent session (N1).
4. **Surfaces.** TUI toasts with startup replay, a cost footer that
   needs no build step (host `TextRenderable` via dynamic import,
   shape declared in `src/opentui.d.ts`), and a hand-inlined desktop
   GUI bundle contract - all fed by one server-decided notice log
   (`src/notices.ts`, `src/tui.ts`, `src/gui-experimental.cjs`).
   Our notices stop at stderr/log/RPC; a user watching only the TUI
   never sees them.
5. **Automatic host-tools advertisement.** Tools flow from the
   request's own call options (minus a closed native set), so new
   host tools appear without config edits; the bundled skill teaches
   the model the bridge exists (`decideHostTools`, `src/skill.ts`).
   Our explicit allowlist is safer to audit but inert until a human
   edits a file (N15/N16).
6. **Refusal-shaped robustness.** Handshake retry keyed on finite
   JSON-RPC codes with confirmed-teardown child replacement (N7);
   discovery that leaves the scratch area only after confirmed
   removal and never withholds a catalogue for hygiene failures;
   activation that logs exactly one line per failure mode, with
   hostile-error rendering (throwing getters, null-prototype objects)
   bounded by `sanitize()` (ARCH sec. 3.7, `src/redact.ts`).
7. **Release engineering.** Dual-platform CI, LF-pinned reproducible
   tarballs, pack-contents + packed-smoke verification, and a
   manual-dispatch staged-publish workflow with OIDC trusted
   publishing (`scripts/`, `.github/workflows/publish-npm.yml`).
   Also: dangerous misconfiguration fails activation loudly
   (invalid explicit `bridgeBinary`, native tool named in the
   bridge allowlist) where we warn-and-ignore.
8. **Live acceptance rigs.** Operator-run, budget-guarded
   (`ALLOWED_MODELS`), artifact-producing drivers against a real
   host + real runtime (`tools/acceptance/`, ~6,600 lines). The
   *script* form conflicts with our mandate (section 7); the
   encoded traps and assertions are valuable as a manual checklist.

## 5. Our major advantages (preserve, do not replace)

1. **Layered reusable ACP core.** `src/process|acp|session|state|
   permissions|config|logging` are agent-agnostic contracts with a
   pure immutable state reducer (unknown updates audited, never
   thrown), a capability ledger, and enforced import direction.
   PVLPM has no equivalent layer: its client hardcodes Vibe
   extensions and OpenCode Effect types throughout. This is also
   the Hermes-relevant asset (section 9).
2. **Standalone diagnostic CLI.** `--check` proves discovery +
   handshake against the real harness with a zero-prompt guarantee
   asserted from the fake agent's log in integration tests. PVLPM
   offers no operator diagnostic short of activating the plugin.
3. **Jailed reverse surface in the core.** fs root jail with
   realpath/symlink containment and terminal hosts with byte caps
   and env filtering exist and are tested - unused by the provider
   by design (R4), available to the CLI/facade for other hosts.
4. **Node/npm portability and compiled artifacts.** Node >= 20,
   `dist/` output, committed lockfiles, `bin` launcher with
   missing-build exit 3. No Bun, no source execution by the host,
   no FFI. This is what makes the WSL/Desktop topologies in F13
   debuggable at all.
5. **Enforced security mandates.** ESLint restricted-import/syntax
   rules plus `audit:mandate`: dependency allowlist per package,
   shell-string and network bans, credential-read bans, and the two
   scoped exceptions (billing literals only in `billing.ts`;
   `node:net`/`listen()` only in `bridge.ts`/`bridge.mjs`) are
   machine-checked in CI, not conventions. PVLPM's equivalent
   posture is documented intent plus a scrubbed child env.
6. **Prompt inactivity timeout (F12).** PVLPM has no prompt bound
   at all - a silent `vibe-acp` hangs the turn until host abort
   (their docs do not claim otherwise). Ours cancels agent-side
   after 300 s of silence (activity from other sessions does not
   reset it), drops late updates via the turn-closed gate, and
   preserves inflight recovery. Control requests keep fixed
   timeouts. This closed a real live failure (121 s streamed turn
   cut mid-sentence by the old fixed wall).
7. **Fail-closed operator defaults.** Bridge off until a file-only
   allowlist says otherwise (D4); `allowPayg` default false
   (PVLPM defaults true - their sec. 5 "billing follows the account");
   settings-file keys win and plugin-option copies of security
   keys are refused with a naming warning; every reverse request
   gets a result or an explicit JSON-RPC error (deadlock-proof,
   test-proven).
8. **Persistence that survives host/plugin churn.** Config-dir
   rows keyed by session id only (50-row cap, 1 MiB store cap,
   tombstone merge-on-save F3) are unaffected by plugin-id renames
   - the exact event that orphaned PVLPM 0.3.x rows in 0.4.0 - and
   by host storage migrations. Cost: the N3 tmp-name race, which
   is fixable without giving this up.
9. **Elicitation live-push reliability (F13, working tree).**
   PID-verified loopback-first transport whose events carry the
   location tag attached clients require; plugin-surface fallback
   with hydration rendering and a 120 s unseen-grace cancel that
   restates the question in chat instead of hanging 30 minutes;
   same-installation pty-TUI proof. PVLPM's service discovery is
   the ancestor of the loopback path; the grace/fallback depth and
   the topology analysis (Desktop sidecar vs shared service) are
   ours.
10. **Thinking-confirmation semantics backed by live probes (F11).**
    PVLPM's `select()` requires snapshot equality for every option
    including thinking; our F11 live Windows evidence showed the
    `thought_level` snapshot is stale by construction (per-model
    persisted writes vs catalog-default display), making every
    non-default variant unusable under snapshot equality. We
    confirm thinking by write-ack + advertised-choice validation
    and keep exact equality for model/other options. Do not
    "align" this back without a live reproduction (Assumption:
    PVLPM's flow may move the snapshot in its write order; the
    divergence is recorded, not resolved, here).
11. **Fake-agent-first discipline with scenario breadth.** 18
    prompt scenarios + 12 modifiers in one deterministic peer,
    cross-process state dir for lineage tests, and conditional
    real-server suites that skip cleanly without an `opencode`
    binary. No test sends a real prompt (mandate), so CI is
    hermetic and billable-free by construction.

Architectural decisions to preserve explicitly: the facade/core
split and import direction; two-package layout with `file:..`
linkage; compiled-dist distribution; config-dir persistence behind
the `SessionStore` adapter; file-only security keys; bridge
default-off pending D4; billing confinement to one audited file;
reap-only plugin exit guard (no signal handlers, no
`process.exitCode` writes from plugin code).

## 6. Ranked enhancement recommendations

Ratings: usefulness U and complexity C on 1-10 (10 = most useful /
most complex). Priority reflects U adjusted for mandate fit and
risk. "Status" is our current state, Verified in source unless
marked. None of these requires Effect, Bun, new runtime
dependencies, or mandate exceptions, except N14/N15 which require
recorded decisions first (noted per item).

### N1 - Register the host retry veto - U8 C1 - High

- **Benefit:** the host never replays a Vibe turn after a retryable
  error, removing a double-send risk against persistent sessions
  and duplicate spend on ambiguous failures. PVLPM: "a Vibe turn
  is never replayed by the host" (ARCH sec. 3.5) via
  `ctx.session.hook("retry", vetRetry)` setting
  `decision = {retry:false}` (`plugin.ts:847-851`).
- **Status:** absent (Verified grep: no retry hook registration in
  provider `index.ts`). The hook type exists in installed
  `@opencode/plugin` 2.5.1 (`effect/session.d.ts:139-213`,
  `SessionRetry` in `SessionHooks`); our promise
  `ctx.session.hook` registers by the same names
  (`context|compaction|title|model.request` today).
- **Approach:** register a `retry` hook beside the existing session
  hooks in `createProviderPlugin`; veto only when the error's model
  providerID is `vibe-agent` (defensive: hook may be global);
  log/notice once per veto. Confirm the promise-flavor hook name
  and decision shape against installed types at implementation
  time (one-line type probe in the PR).
- **Files:** `opencode-vibe-provider/src/index.ts` (+ unit test,
  real-server loading assertion if the harness allows).
- **Deps/security:** none. Reduces spend risk; no new surface.
- **Acceptance:** fake/host-level test shows `decision.retry ===
  false` for a vibe-agent error and untouched decisions for other
  providers; existing suites green.

### N2 - Send fork `messageId` in `_meta` as well as top-level - U7 C1 - High

- **Benefit:** if Vibe's router indeed drops unknown top-level
  fields (PVLPM's in-code claim, citing their wire experience),
  our top-level-only fork silently forks the whole session or at
  the wrong boundary on the real runtime; our fake agent accepts
  any shape, so current tests cannot see this. Sending both is
  harmless against either reader.
- **Status:** ours sends `{sessionId, messageId, cwd, mcpServers}`
  only (`src/session/manager.ts:546-551`); PVLPM sends top-level
  **and** `_meta:{messageId}` (`acp/client.ts:499-506`). Whether
  real `vibe-acp` requires `_meta` is **Assumption** from PVLPM's
  comment - cheap to satisfy unconditionally.
- **Approach:** add `_meta:{messageId}` to the manager's fork
  request; extend a fake-agent fork scenario to assert both wire
  fields from `FAKE_AGENT_LOG`. Whole-session fork (no messageId)
  is a separate optional follow-up, not required here.
- **Files:** `src/session/manager.ts`, `tests/fake-agent/` scenario
  or integration assertion, `tests/unit/session.test.ts`.
- **Deps/security:** none.
- **Acceptance:** wire assertion green; manual live fork check
  recorded when next authorized (do not block merge on it).

### N3 - Unique temp name in the session store save - U6 C1 - High

- **Benefit:** closes a real multi-process data-loss race. Our
  `FileSessionStore.save` re-reads/merges then writes a **fixed**
  `<path>.tmp` and renames (`store.ts:153`): two OpenCode processes
  (shared service + sidecar is a documented topology, F13) saving
  concurrently can write the same tmp file; a peer's merge-read
  during the peer's write parses torn JSON, reads empty, and its
  rename then overwrites the other's rows. Our own core config
  manager already uses the correct pattern:
  `` `${configFile}.${process.pid}.${Date.now()}.tmp` ``
  (`src/config/manager.ts:114`).
- **Status:** merge-on-save + tombstones (F3) mitigate row loss
  across sequential saves; the torn-tmp window is open (Verified).
  PVLPM avoids the class via host SQLite storage, unreachable from
  our promise ctx (N18).
- **Approach:** mirror the config manager's pid+timestamp tmp
  naming in `store.ts` (and audit `catalog-cache.ts` for the same
  pattern - it does not use `.tmp` today, Verified grep).
  Optionally unlink stale tmp siblings best-effort on save.
- **Files:** `opencode-vibe-provider/src/store.ts`, unit test with
  two interleaved stores over one path.
- **Deps/security:** none; strictly safer.
- **Acceptance:** concurrent-save test shows both processes' rows
  survive; torn foreign rows still read as empty (existing rule).

### N4 - Fork/rewind before|through boundary semantics - U7 C4 - High

- **Benefit:** fork/revert from the newest message (the normal
  OpenCode gesture, which names the assistant answer) cuts at the
  intended side of that turn instead of always at "user messages
  before it". PVLPM hit this in production and fixed it in 0.4.1
  (changelog): `through` keeps the turn the answer ended,
  `before` keeps everything shown before it.
- **Status:** structural absence Verified: `userCutFor` returns
  one count (`sessions.ts:942-952`); `applyFork`/`applyRevert`
  take only a message id. Whether a user-visible mis-cut occurs
  with our host version is **Assumption** until reproduced.
- **Approach:** extend the context snapshot with a per-message
  place map (`{user:boolean, before:number}` - PVLPM
  `ContextPlace`, ARCH sec. 3.4); fork events map to
  `{type:"before"|"through", messageID}` (host fork hook already
  observed in `index.ts`); `through` on an assistant boundary =
  users-before + 1 when that answer's user turn is fully
  delivered, else fall back. Keep every failure path on today's
  seeded-restart fallback. Reproduce first with a fake-agent
  scenario (fork at assistant id, assert retained lineage) -
  if the scenario shows no divergence on our host version,
  downgrade to a recorded no-op.
- **Files:** `opencode-vibe-provider/src/sessions.ts`
  (`observeContext`, `userCutFor`, `applyFork`, `applyRevert`),
  `index.ts` branch-event decoding, fake-agent scenario, unit +
  integration fork tests.
- **Deps/security:** none; lineage-only change.
- **Acceptance:** fake-agent fork-at-answer scenario proves the
  retained prefix for both boundary types; existing fork-rewind
  suites green unchanged.

### N5 - Resolve the bridge interpreter like `vibe-acp` itself - U6 C3 - Medium

- **Benefit:** the bridge starts under GUI-launched hosts whose
  PATH lacks `node` (the same documented PATH divergence our core
  discovery works around). Today `index.ts` passes the literal
  `"node"` (env `VIBE_AGENT_BRIDGE_BINARY` overrides) and Vibe
  spawns it by bare name; PVLPM canonically resolves a node binary
  at activation (absolute, existing file, realpath; relative PATH
  entries skipped) and **never** uses `process.execPath` - under a
  packaged host that is the host binary, which cannot run
  `bridge.mjs` as a script interpreter (`locate.ts:174-204`).
- **Status:** literal-name spawn (Verified `bridge.ts:188`,
  `index.ts:221`); no validation, no known-location fallback.
- **Approach:** reuse core discovery machinery (PATH walk +
  known locations, incl. possible `node` next to known installs)
  behind a small `resolveBridgeBinary()` in the provider; pass
  the absolute path as descriptor command; on failure, disable
  the bridge with the existing notice (provider unaffected),
  mirroring PVLPM's `hostTools.disabled`. Keep the env override
  as the explicit escape hatch, validated as an existing file.
- **Files:** `opencode-vibe-provider/src/index.ts`,
  `src/bridge.ts` (descriptor), unit tests for resolution
  failures; possibly a small helper in provider `settings.ts`.
- **Deps/security:** none; fewer ambient-PATH surprises.
- **Acceptance:** descriptor carries an absolute existing file in
  tests; missing-node simulation disables bridge with notice and
  provider still publishes models.

### N6 - Track withdrawn steers by id - U5 C2 - Medium

- **Benefit:** a steer message the user deletes from the inbox
  before Vibe accepts the turn must not cancel the turn anyway.
  PVLPM records steers in a per-turn set, forgets withdrawn ids
  on `session.inbox.cancelled`, and fires nothing when the set
  empties (ARCH sec. 3.5, `turn.steer_withdrawn` note).
- **Status:** ours stores `pendingSteer` as a boolean
  (`sessions.ts:923`); `withdrawWake` handles wakes on inbox
  cancellation but no steer withdrawal exists (Verified:
  `index.ts:512-513` routes cancelled to wakes only).
- **Approach:** replace the boolean with a bounded `Set<string>`
  of steer inbox ids on the entry/turn; `steer()` adds,
  acceptance-evidence firing consumes non-empty sets;
  `inbox.cancelled` also withdraws the id. Keep every existing
  guard (own-message, parked, no live turn).
- **Files:** `opencode-vibe-provider/src/sessions.ts`,
  `src/index.ts` (event routing), unit tests.
- **Deps/security:** none.
- **Acceptance:** unit: enqueued-then-cancelled steer does not
  cancel the turn; live steer still cancels on first acceptance
  evidence (existing tests).

### N7 - Refine elicitation-refusal handshake retry - U5 C5 - Medium

- **Benefit:** distinguishes "runtime refused the capability"
  (finite JSON-RPC code) from transport death, and replaces the
  child - after **confirmed** teardown - when the refusal ended
  the connection, instead of retrying `initialize` on a corpse
  or beside an unproven-gone predecessor. PVLPM
  (`acp/client.ts:346-443`, `restart()` refuses replacement when
  teardown is unconfirmed).
- **Status:** ours retries once on the same connection for any
  error and drops elicitation (`src/acp/client.ts:306-318`,
  Verified). On transport death the retry fails on the closed
  connection and the error surfaces; the next open spawns fresh -
  acceptable but strictly worse than PVLPM's state machine, and
  it conflates refusal with flake.
- **Approach:** gate the same-connection retry on a finite
  numeric JSON-RPC `code` (transport errors pass through); for
  the ended-connection case, close out and let the facade/manager
  spawn a replacement child (the manager-facing seam already
  recreates agents per session), rather than respawning inside
  `AcpClient`. Keep the one-retry bound and the log line.
- **Files:** `src/acp/client.ts`, `tests/unit/acp-client.test.ts`,
  fake-agent `init-error` modifier scenarios (refusal-alive,
  refusal-ended, transport-death).
- **Deps/security:** none; containment posture unchanged (we
  never spawn beside an unconfirmed child from this path).
- **Acceptance:** three scenario outcomes pinned; no behavior
  change on the happy path (existing handshake tests green).

### N8 - Config compatibility for migrants: `VIBE_ACP_PATH`, idle key alias - U4 C2 - Low

- **Benefit:** users switching between the two plugins keep one
  mental model: PVLPM resolves the binary via option ->
  `VIBE_ACP_PATH` -> PATH -> uv dirs (`locate.ts`, ARCH sec. 3.7
  companion) and names its idle setting `idleTimeout` (minutes,
  default 5); ours has no env override (Verified grep: zero hits
  for `VIBE_ACP_PATH` in our sources) and uses
  `idleTimeoutMinutes` (default 15).
- **Approach:** add `VIBE_ACP_PATH` to core discovery precedence
  (config file -> env -> PATH -> known locations), documented in
  both READMEs; accept `idleTimeout` as a deprecated alias of
  `idleTimeoutMinutes` in `vibe-agent.json` decoding with the
  existing one-warning style. Keep our 15-minute default (record
  the choice; the value is not load-bearing).
- **Files:** `src/process/discovery.ts`, provider
  `src/settings.ts`, docs.
- **Deps/security:** env override is operator-controlled like
  PVLPM's; discovery already validates executability. No plugin
  options change.
- **Acceptance:** discovery unit tests for env precedence and
  relative/unusable env values (refuse, never silently fall
  through to a different install); settings alias test.

### N9 - Emit known-zero `cacheRead` (after verifying host behavior) - U4 C1 - Low

- **Benefit:** if OpenCode 2.5.1's meter treats
  `cacheRead: undefined` as an unknown split, sessions that never
  hit the cache show a zero/empty context meter - PVLPM's 0.4.2
  fix targeted exactly this (`convert.ts:298-321`).
- **Status:** ours already reports the whole prompt as
  `noCache` (`usage.ts:139`), but leaves `cacheRead: counts.cached`
  (undefined when absent, `usage.ts:140`). Identity of host
  behavior is **Assumption**.
- **Approach:** first pin current output in a unit test and, if a
  real-server loading fixture can observe the meter inputs, check
  there; then either emit `cacheRead: 0` when `noCache` is known
  (one-line change in `usageOf`), or record the verified no-op.
- **Files:** `opencode-vibe-provider/src/usage.ts`, `usage.test.ts`.
- **Deps/security:** none.
- **Acceptance:** unit pins `cacheRead: 0` + `noCache === prompt`
  for the absent-counter case (or a recorded measurement showing
  the host already agrees).

### N10 - Honor unsolicited profile switches and `_session/retrying` in the provider - U4 C3 - Low

- **Benefit:** two PVLPM stream-fidelity details we drop.
  (a) An unsolicited `config_option_update` (profile switch)
  replaces cached options and clears pinning/`checkedModel`
  (`sessions.ts` update dispatch; `attested()` re-verifies just
  before dispatch). Ours handles the variant only in the core
  reducer; the provider's pin state can go stale and skip a
  needed write. (b) Vibe's `_session/retrying` extension
  notification is surfaced by PVLPM as a bounded text part
  (`[Vibe is retrying: ...]`) under turn-state guards; ours
  drops it (Verified: no handler in provider sources; core
  audits it as unknown).
- **Approach:** (a) on `config_option_update` for the entry's
  session, invalidate model/thinking pin + allowance-checked
  model so the next turn re-verifies (keep it minimal: reuse
  existing pin-reset paths). (b) map `_session/retrying` to a
  sanitized, capped notice text part only while a turn is live
  and not recovering/parked.
- **Files:** `opencode-vibe-provider/src/sessions.ts` or
  `stream.ts`, facade `onEvent` plumbing if needed, tests.
- **Deps/security:** input sanitized/capped like other notices;
  no new wire surface.
- **Acceptance:** fake-agent scenarios for both; no change to
  pinned-turn behavior in existing suites.

### N11 - Windows CI leg, tree-kill fixture, packed-artifact smoke - U6 C3 - Medium

- **Benefit:** our win32 code paths (taskkill args, named-pipe
  bridge endpoint, `\\.\pipe\` handling, path normalization) are
  unit-tested with simulated platform but never executed on
  Windows in CI - the repository's own known gap, and the
  platform where F13-class topology issues actually bite.
  PVLPM verifies ubuntu+windows and ships `verify:package-contents`
  + `smoke:packed-package` (install the tarball in an empty dir
  and load it).
- **Approach:** add `windows-latest` to the CI matrix for the
  provider build+test subset (root suite is platform-light;
  keep ubuntu for the full gate to bound minutes), plus a
  grandchild-spawn fixture scenario in the fake agent proving
  taskkill/process-group teardown kills the tree **or** records
  the known orphan cases as expected failures with tracking
  notes (honest posture, mirroring PVLPM's documented taskkill
  pid-reuse risk). Adapt the packed-smoke as an ubuntu CI step:
  `npm pack` both packages, install into a temp dir, run
  `--check` against the fake agent from the installed artifact.
- **Files:** `.github/workflows/ci.yml`, `tests/fake-agent/`
  fixture, maybe `scripts/` smoke script (Node builtins only).
- **Deps/security:** CI-only; no runtime change. LF line endings
  for packed files are already the repo norm; add
  `.gitattributes` pinning if missing at implementation time.
- **Acceptance:** windows leg green (or explicitly quarantined
  with a tracked reason); tree fixture verdict recorded either
  way; packed smoke catches a missing `dist/bridge.mjs` class bug.

### N12 - Provider TUI entry: notice toasts + cost footer (R18 deferral) - U6 C6 - Medium

- **Benefit:** closes the last R18-deferred surface. Today
  warnings reach stderr/log/RPC only; a TUI-only user never sees
  a withdrawal or allowance notice, and spend is invisible
  without an RPC client. PVLPM's TUI subscribes-then-replays
  `pending`, dedupes against server notices, and renders
  `Vibe ~$X` in the prompt footer from the host reactive store
  (`src/tui.ts`, ARCH sec. 3.10-3.11).
- **Status:** no TUI entry in either package (R19 removed the old
  delegate TUI; provider never had one). RPC `pending`/`cost`
  already exist server-side (R18), so this is surface work, not
  protocol work.
- **Approach:** add a `./tui` export to the provider package
  (compiled `dist/tui.js` must load through the host's TUI plugin
  loader - **verify the loader accepts built JS**; PVLPM's
  source-shipping sidesteps this, which is precisely why this is
  C6 not C2). Footer reads cost via the existing RPC `cost`
  method on first render + `cost` events after; toasts via
  `notice` events + `pending` replay. No build-step assumptions
  beyond our existing tsc output; degrade silently when host
  TUI APIs are absent.
- **Files:** new `opencode-vibe-provider/src/tui.ts`,
  `package.json` exports, `rpc.ts` (unchanged contract),
  TUI-side unit tests with a fake host context.
- **Deps/security:** no new runtime deps (host peers only, shape-
  declared like PVLPM's `opentui.d.ts` if needed). TUI entry
  must import no facade/process/network modules (the R19-era
  invariant for the old panel), only RPC + host UI types.
- **Acceptance:** fake-host test renders footer from RPC cost and
  toasts a replayed pending notice exactly once; loading suite
  still green; server-only hosts unaffected.

### N13 - Register `/vibe-<name>` commands - U5 C4 - Medium

- **Benefit:** Vibe's own operations (`usage`, `mcp`, `reload`,
  `log`) become reachable from the OpenCode command palette with
  arguments, where today they are unreachable (typing `/usage`
  in OpenCode does nothing for a Vibe session, and our system
  note - unlike PVLPM's - never tells the model so).
- **Status:** absent (Verified). PVLPM registers four commands
  via the command domain; execution submits `/<name> <args>` as
  the prompt text with host delivery unchanged
  (`config.ts:117-145`, `plugin.ts:1070-1100`). Excluded by
  PVLPM and rightly: `/compact` (host owns), `/help`, `/retry`.
- **Approach:** register the same four via the promise ctx
  command surface (confirm shape against installed 2.5.1 types);
  `execute` routes through the session registry as a lone-command
  prompt (our `commandPrompt` equivalent path already handles
  bare commands without images). Add one sentence to the seed
  identity note naming the `/vibe-<name>` reachability, mirroring
  PVLPM's note discipline (command list stays in descriptions).
- **Files:** `opencode-vibe-provider/src/index.ts`,
  `src/instructions.ts` (note), tests.
- **Deps/security:** commands only submit prompt text to the
  user's own session; no new execution surface.
- **Acceptance:** fake-agent test: `/vibe-usage 30d` delivers
  `/usage 30d` as a lone command prompt; `/compact` unaffected.

### N14 - Publish Vibe approval modes (gated) - U5 C5 - Medium, decision required

- **Benefit:** users could select Vibe's own approval posture
  (`ask` default; `accept-edits`, `smart-approve`, `auto-approve`)
  per model/session instead of OpenCode-policy-only control.
  PVLPM publishes `mode` as a per-model model option plus a
  per-request provider override, written third in its
  model->thinking->mode control order (`config.ts:100`, ARCH sec. 4.4).
- **Status:** our plumbing supports it (`setConfigOption` generic
  in manager + facade, Verified) but nothing publishes or writes
  `mode` (Verified grep). **Mandate tension:** AGENTS.md says
  never auto-approve requests in the provider; `auto-approve` is
  Vibe-side approval delegation. Publishing it by default would
  contradict the recorded posture.
- **Approach (if approved):** publish only `ask` +
  `accept-edits` + `smart-approve` as variants/options;
  `auto-approve` only behind a file-only setting (e.g.
  `allowAutoApprove: true` in `vibe-agent.json`, default false)
  with a warning naming the file - the same pattern as
  `hostTools`. Write via existing `setConfigOption("mode", ...)`
  with snapshot confirmation; default remains `ask` and absence
  means no write (Vibe posture untouched). Record as a new
  decision (D9 candidate) before implementing.
- **Files:** `opencode-vibe-provider/src/publish.ts`,
  `src/settings.ts`, `src/sessions.ts` (control order),
  `docs/vibe-provider.md`.
- **Deps/security:** no new deps; security-significant - requires
  the decision record and explicit docs that OpenCode policy no
  longer gates Vibe-internal operations in `accept-edits`/
  `smart-approve`/`auto-approve` (PVLPM ARCH sec. 4.3 wording is the
  model).
- **Acceptance:** decision recorded; variants publish only
  advertised modes; write-confirmation failure refuses the turn
  fail-closed; fake-agent mode scenario green.

### N15 - Wire the bridge automatic mode (post-D4 decision) - U7 C6 - Medium-High, gated

- **Benefit:** the bridge becomes useful without hand-curating a
  tool list: tools advertise from the host request minus native
  duplicates (PVLPM's default), including `question` when
  elicitation is unavailable - the tested F13 fallback for
  Desktop-WSL topologies where loopback forms cannot render.
- **Status:** the automatic branch already exists
  (`advertisedToolsFor` mode `"auto"`, native-set exclusion,
  question-drop rule, tool steers - `sessions.ts:694-722`) but is
  **unreachable**: `index.ts:219` builds the bridge only for a
  non-empty explicit array, and settings decode only
  `null|array` for `hostTools` (Verified). D4's four live points
  PASSED on 2026-12-12 in an isolated interactive instance for
  explicit-list mode (`docs/qa/phase3-d4-live-verification.md`,
  roadmap sec. 10 D4: "VERIFIED; DECISION: keep OFF by default").
  Correction 2026-12-13: this item's earlier text misstated D4 as
  pending. What D4 did not exercise live is `"auto"` advertisement
  (tools from call options), so N15's remaining gates are the
  owner's default-on decision plus fake-agent auto-mode proof, not
  a repeat of D4.
- **Approach:** extend settings decode with an optional
  `"auto"` value (file-only, like the array), build the bridge
  when mode is `"auto"` or a non-empty array, and pass the mode
  through (the sessions branch is ready). Keep `null`/absent =
  off unless the owner decides otherwise. Do **not** flip the
  absent-default on by parity alone; PVLPM's on-by-default remains
  their risk choice, not ours to copy blindly.
- **Files:** `opencode-vibe-provider/src/settings.ts`,
  `src/index.ts`, `src/sessions.ts` (wire only), docs
  (`vibe-provider.md` host-tools section + roadmap D4 update).
- **Deps/security:** no new deps; widens the exposed tool surface
  by design - hence the gate. File-only setting preserves the
  cloned-repo protection.
- **Acceptance:** D4's four points (explicit-list mode) observed
  live 2026-12-12 and recorded; fake-agent auto-advertisement
  tests (tools from call options, native exclusion, question-drop
  with elicitation) green; absent setting still boots with no
  bridge process; owner default-on decision recorded.

### N16 - Bundled host-tools skill registration - U4 C5 - Low (with bridge on)

- **Benefit:** the model learns the bridge exists from OpenCode's
  own skill catalogue (the system block names the skill id before
  any tool description can), instead of only from steers in
  descriptions. PVLPM registers `skills/vibe-agent-host-tools/
  SKILL.md` in-process via `ctx.skill.transform`, disposed with
  the plugin, writing nothing to user skill folders (`src/skill.ts`).
- **Status:** absent; and worthless while the bridge is off
  (our default), which is why this is Low and sequenced after
  N15. Our system note + `TOOL_STEERS` already carry the
  per-tool guidance.
- **Approach:** only if N15 lands: ship the SKILL.md content as a
  string in the provider, register via ctx skill domain when
  present (soft-fail with one notice when absent, PVLPM sec. 2.4
  pattern), name it in the seed note only when registered.
- **Files:** new `src/skill.ts` (or inline in `index.ts`),
  `src/instructions.ts`.
- **Deps/security:** none; registration is in-process only.
- **Acceptance:** skill id appears in host catalogue in a
  loading-suite assertion when bridge on; absent domain degrades
  silently (one notice).

### N17 - Documentation drift bundle - U3 C1 - Low (quick win)

- **Benefit:** the next reader (or agent) stops trusting stale
  status. Verified stale items: `docs/acp-compatibility.md`
  (T20-era) marks `session/fork` and `session/set_config_option`
  "not implemented" - both are implemented
  (`src/session/manager.ts:518`, facade `setConfigOption`);
  AGENTS.md known-gaps repeats the fork claim; `docs/vibe-provider.md`
  lines 15-16 still say "no host-tools bridge" while its own
  Phase-3 section documents the bridge; provider `NOTICE` omits
  `form-service.ts` from the adapted-files list (F13, working
  tree). Also record the 15-vs-5 idle default choice (row 25) in
  the same pass.
- **Approach:** docs-only corrections with citations to the
  implementing files; no behavior change.
- **Files:** `docs/acp-compatibility.md`, `AGENTS.md`,
  `docs/vibe-provider.md`, `opencode-vibe-provider/NOTICE`.
- **Acceptance:** grep for the stale claims returns nothing;
  `audit:mandate` still clean (NOTICE is not scanned source, but
  keep the MIT block intact).

### N18 - Revisit host storage when the promise ctx exposes it - U5 C7 - Low, trigger-based

- **Benefit:** PVLPM's host-storage rows are transactionally
  safe across processes and reload generations with no tmp-file
  window at all. Ours approximates this well (N3 + merge-on-save)
  but remains file-based.
- **Status:** `ctx.storage` exists only on the Effect ctx
  (Verified: installed 2.5.1 promise `host.d.ts`/`runtime.d.ts`
  expose no storage domain; `storage.d.ts` is Effect-schema
  typed). Our `SessionStore` adapter was designed for this swap
  (roadmap R11 deviation note).
- **Approach:** no action now. Revisit trigger: promise ctx gains
  a storage domain (check on each `@opencode/plugin` bump), then
  implement `HostSessionStore` behind the same interface and
  keep the file store as fallback. Do not adopt the Effect entry
  to get storage alone.
- **Files (future):** `opencode-vibe-provider/src/store.ts`,
  `src/index.ts`.
- **Acceptance (future):** rows survive reload + second process
  with no merge code; file fallback paths still tested.

Concepts worth adapting but not items above: PVLPM's
discovery scratch-parent ownership proof (symlink/foreign-owner
refusal) applies to our bridge endpoint directory creation -
worth a hardening look when next touching `bridge.ts` (fold into
N5's PR if convenient, U3 C2). Their one-line-per-failure-mode
activation logging is a style guide for our discovery failure
notices, not a code import.
## 7. Features and approaches we should not adopt

1. **The Effect framework wholesale.** PVLPM's fibers give it
   interruptible permission asserts and scoped disposal, but at
   the price of an `effect` runtime dependency (outside our
   allowlist), a second programming model across every module,
   and Bun-coupled tooling. Our promise + `AbortSignal` design
   reaches the same user-visible outcomes for asserts (abort ->
   cancelled, dispose -> cancelled; Verified in
   `permission-bridge.ts`). Adopt behaviors (N1, N6), not the
   framework. Revisit only if OpenCode makes the Effect entry the
   sole supported surface.
2. **Bun-FFI Job Objects.** Technically superior containment on
   Windows, but it requires `bun:ffi`, refuses to run children
   without it, and breaks Node portability (a hard mandate).
   A Node-native equivalent would need a native addon - also
   forbidden by the dependency allowlist. Keep process groups +
   `taskkill /T`, prove the tree fixture (N11), and keep the
   residual orphan risk documented (as PVLPM documents its
   `taskkill` opt-in's pid-reuse hazard).
3. **Shipping TypeScript source / Bun-canonical tooling.** No
   build step is a deployment feature of their host coupling,
   not a virtue in itself: it forfeits compiled-artifact
   verification, shifts load failures to user machines, and
   chains us to Bun's loader semantics in TUI/GUI entries. Our
   `dist/` + pack-content CI assertions catch a class of release
   bugs source-shipping cannot.
4. **On-by-default bridge without an owner decision.** PVLPM's
   default is a considered risk choice backed by their live rigs.
   Our D4 gate (four manual live-verification points) PASSED on
   2026-12-12 for explicit-list mode; default-off was then kept by
   recorded owner decision (roadmap sec. 10 D4). N15 wires the
   `"auto"` capability; flipping any default requires that owner
   decision (plus auto-mode fake proof), not parity envy.
5. **Auto-approve mode as a published default.** See N14:
   selectable only behind a file-only opt-in if a decision
   record approves it at all. The mandate sentence "never
   auto-approve requests" governs our code paths; a user setting
   is a decision-log change, not a feature toggle to ship
   silently.
6. **Live-prompt acceptance *scripts*.** PVLPM's rigs are
   well-built and budget-guarded, but our mandate is categorical:
   never send a model prompt from a test, script or automation;
   live verification happens in interactive sessions the user
   explicitly authorized. Adapt the rig's *assertions* into the
   D4 manual checklist; do not import the driver.
7. **Host storage via the Effect entry (today).** N18 records
   the trigger; until the promise ctx exposes storage, adopting
   it means adopting Effect - rejected above. Our file store +
   N3 is the correct interim.
8. **Plugin-id-namespaced storage keys.** PVLPM's 0.4.0 rename
   orphaned every 0.3.x catalogue and session row by design
   (their changelog is admirably blunt about the one-time
   re-seed). Our session-id-keyed config-dir rows do not have
   this failure mode; do not reintroduce namespace coupling.
9. **Wholesale module mirroring.** Several of our files already
   mirror PVLPM names because R1-R18 adapted them; further
   mirroring for its own sake (e.g. splitting our `sessions.ts`
   into their `plugin.ts` + `acp/sessions.ts` + `model/prompt.ts`
   shape) buys churn without behavior. Refactor only when a
   change (N4, N10) needs the seam.

## 8. Quick wins versus major improvements

| Bucket | Items | Why |
|---|---|---|
| Quick wins (<= 1 day each, no decision needed) | N1 retry veto, N2 fork `_meta`, N3 tmp naming, N9 cacheRead zero (after probe), N17 docs bundle | Single-file or few-line changes with existing test rigs; each closes a verified gap or race |
| Small improvements (days) | N6 withdrawn steer, N8 env/alias compat, N5 bridge interpreter, N10 profile-switch/retrying, N11 CI leg + fixture | Bounded features with fake-agent proof paths |
| Medium projects | N4 fork boundaries, N7 handshake retry, N13 `/vibe-*` commands | Cross-file protocol/state work; fake-agent scenarios first |
| Decision-gated majors | N12 TUI entry, N14 approval modes, N15 bridge auto default, N16 skill | Each needs either a decision record (N14; N15 default-on - D4 explicit-list live evidence already recorded 2026-12-12), or host-loader verification (N12); sequence after the quick wins land |
| Not now (triggers recorded) | N18 host storage | Revisit on `@opencode/plugin` bumps |

## 9. Relevance to a future Hermes integration through ACP

Neither codebase mentions Hermes (Verified grep: zero hits in
either `src/` tree). Everything below is inference from
architecture, marked as such.

**What transfers from our side (the reusable 80%):** the generic
core (`process` discovery/spawn/kill/env, `acp` client + registry +
capability ledger, `session` manager, pure `state` reducer,
`permissions` queue/policy, file logging + redaction) and the
fake-agent-first test discipline are agent-agnostic. A Hermes
facade would follow the `src/vibe/` pattern: one agent-specific
module translating Hermes' wire dialect (extensions, config
options, usage shape) onto the generic session manager, with
import-direction tests keeping it honest. Two seams need work
first: the `AcpTransport` interface in `src/core/transport.ts`
currently has **no implementation** (Verified: contract only -
either implement it as the Hermes seam or delete it so
nobody builds on a fiction), and `SessionManager` assumes one
active session per client - Hermes' concurrency model is unknown
(Assumption) and may need the multi-session shape our provider
registry already demonstrates one layer up.

**What does not transfer:** `opencode-vibe-provider/` wholesale.
Its sessions registry is Vibe-coupled in at least six places:
the billing extension reads (mandate-confined to one file -
a Hermes billing/identity equivalent would need its own
decision + audit amendment), `_rewind/to` and fork `_meta`
conventions, catalogue-file metadata parsing (`limits.ts`
reads Vibe-home files), `_meta.thinking_levels`, the AGENTS.md
dedup trust rules, and `usage_update` bracket semantics. The
*patterns* transfer - fingerprint lineage + inflight/replay
recovery, generation routing, park/continuation for host
tools, PID-verified loopback forms, Symbol.for registries -
but each must be re-derived against Hermes' actual wire
behavior with fake-agent scenarios first.

**What PVLPM contributes to a Hermes effort:** negative
knowledge. Its client is single-purpose by construction (Vibe
hardcoded in `acp/client.ts`, Effect/Bun throughout), so there
is nothing to reuse for a second agent - but its ARCHITECTURE
is a checklist of protocol questions to ask of any ACP agent
before adapting: What does its usage report actually measure?
Which fields does its router drop? What survives a reload?
Where is approval decided? Answering those for Hermes through
`--check`-style probing (our CLI pattern) is the correct first
step, and it is work PVLPM's shape cannot do for us.

Recommendation: if Hermes is pursued, budget it as *core reuse
+ new facade + new provider (or headless consumer)*, in that
order, and treat our Vibe provider as a reference implementation
of the pattern - not as a template to copy file-by-file.

## 10. Recommended development roadmap

Sequenced for mandate compliance and evidence discipline.
Effort labels are rough (S = days, M = 1-2 weeks of focused
work including tests). Nothing here requires a rewrite.

**Phase A - quick wins (do first, independent, any order):**
N1 retry veto (S), N2 fork `_meta` (S), N3 tmp naming (S),
N17 docs bundle (S). Land as separate small commits per repo
convention, each with its fake-agent/unit proof.

**Phase B - protocol correctness:** N4 fork boundaries (M;
reproduce-first gate), N7 handshake retry (M), N6 withdrawn
steer (S), N9 cacheRead (S, probe-gated), N10 profile-switch +
retrying (S-M). All fake-agent scenarios before provider wiring.

**Phase C - operator compatibility:** N5 bridge interpreter
(S-M), N8 `VIBE_ACP_PATH` + idle alias (S), N11 Windows CI leg
+ tree fixture + packed smoke (M, CI-minutes aware).

**Phase D - surfaces and defaults (decision-gated):** the D4
live-verification points already passed on 2026-12-12 for
explicit-list mode (authorized isolated interactive instance);
on the owner's default-on decision, N15 bridge auto wiring (M)
and its companion N16 skill (S); N13 `/vibe-*` commands (M)
independent of D4;
N12 TUI entry (M-L; loader verification spike first);
N14 approval modes only with a recorded decision (D9) and the
file-only auto-approve gate (M).

**Standing triggers (no scheduled work):** N18 host-storage
check on each `@opencode/plugin` bump; fork live-wire check
(N2) at the next authorized live session; revisit section 7.1
(Effect) only if the host deprecates the promise entry.

Explicitly not scheduled: Effect migration, Job Objects,
source-shipping, bridge default-on without D4, scripted live
prompts, storage-namespace coupling, module-mirroring refactors
for their own sake.

## Appendix - evidence index (primary files consulted)

PVLPM (`/tmp/opencode/pvlpm-ref` @ `52f4a7c`): `package.json`,
`CHANGELOG.md`, `docs/ARCHITECTURE.md` (esp. sections 3.1-3.12,
4.1-4.7, 5, 6), `src/plugin.ts`, `src/acp/client.ts` (716 lines),
`src/acp/sessions.ts` (5,488 lines), `src/acp/bridge.ts`,
`src/acp/permission.ts`, `src/acp/forms.ts`, `src/acp/elicitation.ts`,
`src/model/{prompt,convert,cost,pricing,limits,language-model}.ts`,
`src/runtime/{process,job,locate,router}.ts`, `src/{config,settings,
title,skill,notify,notices,log,temp,catalog}.ts`, `src/tui.ts`,
`src/gui-experimental.cjs`, `src/bridge.mjs`, `test/` (54 files,
21,164 lines), `tools/acceptance/README.md`, `.github/workflows/`.

Ours (HEAD `d1d8fee` + working tree): `package.json` (both
packages), `docs/architecture.md`, `docs/vibe-provider.md`,
`docs/implementation-roadmap.md` (R1-R19, F10-F13),
`docs/acp-compatibility.md`, `src/vibe/index.ts`,
`src/acp/client.ts`, `src/session/manager.ts`,
`src/process/{discovery,kill,manager}.ts`, `src/config/manager.ts`,
`opencode-vibe-provider/src/{index,sessions,store,billing,bridge,
usage,prompt,router,title,settings,discovery,language-model,
permission-bridge,form-service}.ts`, `scripts/audit-mandate.mjs`,
`eslint.config.mjs`, `.github/workflows/ci.yml`,
`tests/fake-agent/fake-agent.mjs`.

Unresolved assumptions recorded for follow-up measurement:
fork `_meta` requirement on real `vibe-acp` (N2), host meter
treatment of absent `cacheRead` (N9), user-visible fork
mis-cut on the installed host (N4), PVLPM thinking-snapshot
equality vs our F11 exemption (section 5.10), Hermes wire shape
(section 9). Each recommendation above states its probe before
its change where an assumption is load-bearing.

## Implementation record - N1, N2, N3, N17, N5, N11, N4, N6, N7, N9, N10 (2026-12-13)

Implemented in the working tree (uncommitted, per task instruction;
F13 changes preserved - pre-change backup taken before editing):

| Item | Status | Evidence |
|---|---|---|
| N1 retry veto | Implemented + Verified | `ctx.session.hook("retry")` provider-scoped + in-handler model check, disposed in cleanup (`opencode-vibe-provider/src/index.ts`); `plugin.test.ts` asserts veto for `vibe-agent` and untouched decision for another provider. Provider suite 189/189. |
| N2 fork `_meta` | Implemented + Verified | `SessionManager.fork` sends `messageId` top-level and in `_meta`; root unit wire capture asserts both fields and the no-capability refusal sends nothing; fake agent records `metaMessageId`, provider fork e2e asserts equality with the top-level id. Root unit 247/247. |
| N3 store lock | Implemented + Verified (stronger than proposed: full lockfile, not tmp names alone) | Exclusive lockfile over read/merge/write/rename, unique pid+UUID tmp, dead-holder steal, fail-closed timeout; format/tombstones/bounds unchanged, no new deps. `store.test.ts` 6/6 incl. genuine two-process writers (40/40 rows) and SIGKILLed-holder recovery; discrimination: pre-N3 store fails the same test (30/40). |
| N17 docs | Implemented | Compat-matrix fork/set_config_option rows + sec. 8.3 corrected with dated note (history preserved); AGENTS.md known-gaps; `vibe-provider.md` bridge sentence + idle-default record; NOTICE lists `form-service.ts` and the retry veto. |

| N5 bridge Node discovery | Implemented + Verified | `bridge-binary.ts` resolves absolute node via core discovery (override validated, PATH, known locations; never `process.execPath`, never bare `"node"`); unresolved -> bridge disabled with diagnostic, provider serving. 7 resolver tests + plugin-level invalid-override test pass. |
| N11 Windows CI / tree / smoke | Implemented (Linux-verified; Windows pending first CI run) | `verify-windows` CI job (provider build/typecheck/unit + root process tests); `tree-fixture.mjs` + 2 containment tests (intact tree killed; orphan: POSIX reached, win32 documented miss asserted as such); `scripts/smoke-packed.mjs` installs both tarballs clean and runs installed `--check` + provider import - PASS locally, wired into Ubuntu CI. |

| N4 fork boundaries | Implemented + Verified (discrepancies reproduced first) | Host boundary `{type,messageID}` + `parentID` now parsed; per-message places + edge retained-counts (before/through/rewind-containing-entry); parent->child pending forks adopted trimmed; fake `_rewind/to` corrected to drop-named semantics. 6 new unit cases + updated legacy/wire expectations pass. |
| N6 withdrawn steers | Implemented + Verified | Bounded per-turn steer-id set (cap 16), `withdrawSteer` on inbox-cancelled, fire only on non-withdrawn remainder. Unit: withdraw-before-acceptance, two-steer, bound. |
| N7 handshake recovery | Implemented + Verified | Finite-code refusal gate; live-connection one-retry; ended-connection typed error + facade replacement only after confirmed teardown (spawnAndStart). Codeless death normalized to `ConnectionClosedError`. 5 unit + 3 facade subprocess cases (fake scenarios init-refuse-elicitation{,-close}, init-crash). |
| N9 cacheRead | Verified no-op (no code change) | PVLPM's shipped `usageOf` is identical to ours (`cacheRead: counts.cached`; their 0.4.2 fix was the `noCache` side, already in R7). No host-contract evidence for emitting 0. 6 pinning tests added (absent/zero/positive/above-input/unknown-input/bracket-absent). |
| N10 profile switch + retrying | Implemented + Verified | `config_option_update` drops pin + allowance check; `_session/retrying` sanitized/capped line via announceNotice, suppressed outside live non-recovering non-parked turns. Unit + fake-agent wire tests (profile-switch, retrying modifiers). |

Gates: root build/typecheck/lint clean; provider build/typecheck
clean; `audit:mandate` clean (111 files). Root unit 256/256; root
integration 49/49 (clean run this phase); provider unit 192/192;
provider integration 25/25 incl. real-server loading. Remaining
items N8 (config compat, partially folded into N5 locations), N12,
N13, N14, N15, N16, N18: deferred (see section 10 phases); none
blocked. The N2 live-runtime fork check and the win32 tree
expectations remain assumptions until observed (manual live session /
first Windows CI run respectively).

## Consolidation record (2026-12-13, Phases A-C final pass)

- **D4:** the four live points passed 2026-12-12 for
  explicit-list bridge mode (`docs/qa/phase3-d4-live-verification.md`);
  this report's earlier "still pending" statements (bottom line,
  row 19, N15, sec. 7.4, sec. 8, sec. 10) were wrong and are
  corrected above. Default-off is the recorded owner decision
  (roadmap sec. 10 D4); N15's remaining gate is that decision plus
  fake-agent auto-mode proof. F13 elicitation delivery is separate.
- **Flake fix:** `prompt-idle-timeout` integration test scaled to
  a 4 s fixed timeout vs a ~6 s / 24-chunk stream (test-only;
  production timeouts unchanged). Green alone, 3x concurrent, and
  in the full root integration suite.
- **Re-verification:** N1-N11/N17 checked against source;
  separability of F13 vs Phases A-C proven in a scratch clone
  (code hunks apply phase-by-phase onto HEAD; only docs appends
  and one import context need manual grafts). F13 left uncommitted.
- **Gates:** root build/typecheck/lint clean, audit clean (111
  files), root unit 256/256, root integration 49/49; provider
  build/typecheck clean, provider unit 192/192, provider
  integration 25/25 incl. real-server loading; packed smoke PASS.
  No commit created by the consolidation pass (authorization
  requested with a per-phase breakdown).
