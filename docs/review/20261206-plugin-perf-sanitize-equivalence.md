# Post-merge security audit: sanitize fast path equivalence (plan 20261206-plugin-perf-fixes, task P07)

Reviewer: independent gem-reviewer (did not implement P01/P03/P05). Branch under review:
perf/p07 at e742f669274d449df377c224f04598f9b00001aa (= main tip; history per .git/logs/HEAD:
b1ecfc6 -> 7a4a0e3 (P02) -> 9472b97 (P01) -> 0cf73b5 -> f25cb6d (P04) -> 1a1b244 (P03) ->
304e744 -> 60179dd (P05) -> e742f66).

Written by the orchestrator from the reviewer's verbatim report because the review sandbox
denied all file writes (approval policy); no content was altered.

## Verdict

PASS WITH FINDINGS. One medium finding (F1, cross-chunk secret reassembly, escalated to the
orchestrator), two observations (F2, F3). No critical finding. Criteria (b), (c), (d), (e)
verified clean; criterion (a) verified clean for every single-field path, with the F1
reassembly edge excepted.

## Method and execution limitation

The review sandbox denies all mutating tools and command execution (write_file, edit, bash,
process.start, git all return approval-policy denials; only read_file works). Therefore:

- No test runs, no git CLI, no `npm run audit:mandate`, no file writes were possible there.
- Static mitigations used instead:
  - Git history evidence read as text from .git/refs/heads/* and .git/logs/HEAD (branch tips,
    reflog of main showing the five perf commits on top of b1ecfc6).
  - Diff-equivalent evidence: every target file was byte-fingerprinted (FNV-1a + length)
    across six sibling worktrees checked out at successive commits spanning b1ecfc6..tip:
    wt-perf-p02@7a4a0e3, wt-perf-p01@022f17a, wt-perf-p03@3e53520, wt-perf-p04@b83a1aa,
    wt-perf-p05@19e07fc, wt-perf-p07@e742f66.
  - A regex-equivalent of scripts/audit-mandate.mjs was implemented and executed in-sandbox
    over all changed files + all of opencode-plugin/src + scripts/ + root package.json.
  - SHA-1 and zlib-inflate were implemented in-sandbox to read the loose b1ecfc6 commit object.

## Evidence

### Git / diff evidence (replaces `git diff b1ecfc6..perf/p07`)

- rpc.ts: fingerprint 86056d3246ea1e7a, 16798 bytes, IDENTICAL in all six worktrees. The two
  children of b1ecfc6 (p02@7a4a0e3, p01@022f17a) differ from each other over
  opencode-plugin/src in exactly {sanitize.ts, store.ts, model.ts, view.ts} - rpc.ts is not
  among them - and rpc.ts is identical again in p03/p04/p05/p07. Conclusion:
  opencode-plugin/src/rpc.ts (EVENT_VARIANTS, oneOf, additionalProperties:false, all caps) is
  byte-identical from b1ecfc6 to perf/p07, i.e. `git diff b1ecfc6 perf/p07 -- opencode-plugin/src/rpc.ts`
  is empty. publisher.ts, session.ts, index.ts are likewise identical in all six.
- store.ts no longer spreads raw input: pre-plan (b1ecfc6 content, store.ts:215-222) built the
  wire as `{ ...clean, invocationId, opencodeSessionID, seq }`. Merged store.ts:234-243 calls
  sanitizeActivityEvent then taggedWire (store.ts:529-540), which copies only
  DECLARED_WIRE_FIELDS (store.ts:496-527) via Object.entries (symbol keys are dropped) and then
  sets the record-authoritative invocationId/opencodeSessionID/seq.
- sanitize.ts changed only at P01 (12545 -> 15096 bytes, stable through p03..p07); redact.ts
  only at P01 (3915 -> 7508); activity.ts at P01 then P05 (31207 -> 34059 -> 34506), matching
  the plan's file ownership.

### Criterion (a): no unsanitized/unredacted string on the RPC broadcast

Single emit path verified: facade ActivityEmitter.emit (src/vibe/activity.ts:771-775) ->
onActivity callback (in-process, execute.ts:205 -> session.ts onActivity) -> store.append
(session.ts:85-88) -> sanitizeActivityEvent (store.ts:238) -> taggedWire (store.ts:243) ->
publisher.publish -> registration.events.emit (index.ts:125). No other publish/emit caller
exists in opencode-plugin/src.

Layer 1 (activity.ts) now sanitizes every declared string field with the default SecretRedactor
(sessionId :338, cwd :351, stopReason :396, message :408, signal :428, requestId :458/:756,
toolCallId/title/kind :447-450, :528-533, :638-659, delta :508, plan entries via
buildPlanEntries, currency via readCost, diff path/oldText/newText via buildDiff, tool_failed
message :699). The facade passes no custom redactor (src/vibe/index.ts:172-176), so the emitter
uses `new SecretRedactor()` (activity.ts:301). ACTIVITY_CAPS equal LAYER2_CAPS field-by-field
(text 4000, title 200, message 1000 = path 1000, diff 20000, plan 100x500, sessionId 256), so the
cap-only fast path is output-equivalent for single fields; invocationId is facade-minted
randomUUID (index.ts:167) and is still capped to 128 by the rebuild in both paths.

EXCEPTION: F1 (see findings) - concatenations of separately sanitized strings are not re-redacted.

### Criterion (b): trust marker only at the root facade emit(), never on the wire

- Marker defined/attached only in src/vibe/activity.ts: LAYER1_SANITIZED/LAYER1_TOKEN
  (Symbol.for registry, :242/:248), markLayer1Sanitized via non-enumerable
  Object.defineProperty (:251-259), called only from the single private emit() (:771-775).
  No other writer exists; store.ts/session.ts/index.ts/publisher.ts/execute.ts contain no
  marker reference, so store.append never applies it.
- Layer 2 reads it only in isLayer1Sanitized (sanitize.ts:132-143) and requires the exact token
  value, so forged/look-alike markers are untrusted; the fast path additionally requires
  custom === undefined (sanitize.ts:168).
- Wire form is declared-fields-only: taggedWire (store.ts:529-540) + DECLARED_WIRE_FIELDS; the
  only remaining event spread is publisher.ts:133 `{ ...event, delta }` over the already
  sanitized wire event (symbol marker dropped by spread). Tests pin: no symbol keys and no
  "layer1-sanitized" in JSON of the wire (sanitize.test.ts:822-823, store.test.ts:473),
  fake/look-alike/spread/JSON markers untrusted (sanitize.test.ts:801-824), wire carries only
  declared fields + store tags (store.test.ts:448-477), spoofed invocationId/opencodeSessionID
  overridden from the record (store.test.ts:97-101, :453-475).

### Criterion (c): plugin-synthesized terminal events always take full layer-2 sanitize

session.ts terminalEvent (:137-150) builds a fresh object with no marker; publish ->
store.append -> sanitizeActivityEvent with no custom redactor and no marker -> full path.
session.ts is byte-identical to b1ecfc6 (never edited by any task). Test-pinned:
session-wiring.test.ts:215-247 - a synthesized failed message containing ANSI + sk- canary +
token=env-secret is redacted on the wire and isLayer1Sanitized(wire) === false.

### Criterion (d): redaction coverage after combined gate + cache

- DEFAULT_REDACTION_PATTERNS semantically identical pre/post (Bearer /gi, key=value /gi,
  sk-[A-Za-z0-9_-]{8,} /g, [0-9a-fA-F]{32,} /g; only a cosmetic space inside the negated class
  differs, covered by \s). DEFAULT_MATCH_GATE (redact.ts:51-55) is the union of the same sources
  with flag "i" - a superset matcher, so a gate miss proves every per-pattern replace is a no-op;
  env secrets are still applied on the gate-miss branch (redact.ts:127). applyEnvSecrets
  short-circuits only when no secrets were collected (:139).
- Cache: bounded Map, REDACTION_CACHE_MAX_ENTRIES = 512 (redact.ts:57), oldest-first eviction
  (:150-152), length bound 256. Tests pin: sequential-equivalence over the corpus
  (logging.test.ts:370-373), identical cache hits (:408-417), length bound (:420-425), entry
  cap with oldest-first eviction (:428-436). Coverage of env secrets, Bearer, sk-, long hex,
  key=value confirmed in the corpus (logging.test.ts:321-362).

### Criterion (e): store byte accounting never exceeds 32 MiB in exact terms

- estimateWireBytes (store.ts:588-647): 2+len for plain ASCII; else 3 bytes/unit, 6 bytes/unit
  when WIDE_ESCAPE (store.ts:631) can fire - covers C0 controls and lone surrogate halves, which
  well-formed JSON.stringify escapes as 6-byte \uXXXX. Proven upper bound >= Buffer.byteLength
  of the serialization for strings, numbers, booleans, null, arrays and objects. Tests pin the
  upper bound incl. unpaired high/low surrogates and control chars (store.test.ts:715-736,
  :815-836).
- Exact switch: exactThreshold = maxTotalBytes/4 (store.ts:158); settleAccountingMode
  (:419-447) re-measures all retained events exactly when the accounted total reaches the
  threshold and is called before evictByBytes in append, so eviction decisions above budget/4
  use exact bytes; below budget/4 the estimate is an upper bound, so exact retained bytes <=
  estimate < 8 MiB. Hence exact retained bytes never exceed 32 MiB
  (DEFAULT_MAX_TOTAL_BYTES = 33554432, store.ts:41). Hysteresis back to estimate below
  threshold/2 keeps the bound. Tests pin: no serialization below quarter of budget
  (exactMeasurementCount === 0, store.test.ts:839-849), exact only from the quarter on
  (:857-875), eviction at budget.

### audit:mandate equivalent (regex re-implementation, executed in-sandbox)

FORBIDDEN_PATTERNS of scripts/audit-mandate.mjs applied per line over 32 files / 423,333 bytes:
all changed files, the corpus test files, all of opencode-plugin/src, all of scripts/, plus
root package.json manifest checks (type=module, engines.node>=20, bin into dist/, dependency
allowlist, package-lock.json present). Result: 0 hits, 0 manifest failures -> CLEAN
(exit-0 equivalent). Plugin package.json unchanged deps (no new dependencies).

## Findings

- F1 (MEDIUM, escalated): cross-chunk secret reassembly not re-redacted on the broadcast.
  src/vibe/activity.ts:723 (`text: parts.join("")`) emits the join of individually sanitized
  assistant deltas without re-sanitizing it; with the P01 cap-only fast path
  (opencode-plugin/src/activity/sanitize.ts:168-169) layer 2 no longer re-redacts it, so
  assistant_completed.text on the wire can contain a secret split across two chunks that the
  pre-plan double-sanitize path redacted. Companion pre-existing path:
  opencode-plugin/src/activity/publisher.ts:132-133 (coalesced assistant_chunk delta, merged
  >4000 chars rejected by host schema and dropped, not broadcast). No corpus test covers
  cross-chunk reassembly. Remediation (routed as follow-up task P08): re-redact the joined text
  at layer 1 and the merged delta at flush, plus cross-chunk corpus tests.
- F2 (observation): wire invocationId/opencodeSessionID are record values, not event fields
  (store.ts:529-540). invocationId = randomUUID (facade), opencodeSessionID = host
  context.sessionID (fallback "unknown"); neither is model-controlled; unchanged vs pre-plan.
- F3 (observation): publisher merged delta over MAX_TEXT=4000 is schema-rejected and dropped
  (caught, publisher.ts:178-189) - correctness, pre-existing, out of scope (research finding 5).

## Test evidence (read statically; NOT executed in the review sandbox)

Pre-merge sign-off already ran root vibe-activity-sanitize+vibe-activity-mapping 33/33 and
plugin sanitize+store+session-wiring+rpc 79/79 first-hand. This audit additionally read:
sanitize.test.ts exhaustive 25-type x per-field corpus with fast-vs-full JSON.stringify equality
(:727) and marker/fake-marker tests (:373-382, :801-824); store.test.ts declared-fields-only
wire (:448-477), spoof guard (:97-101), estimate bounds incl. lone surrogates (:659-836),
exact-at-quarter (:839-875); session-wiring.test.ts synthesized-terminal redaction (:215-247);
logging.test.ts gate/cache/equivalence (:300-436); vibe-activity-sanitize.test.ts marker
non-enumerability and drop on spread/JSON (:405-441).
