# Architecture - opencode-acp-client

Final version (T20), matching the implemented tree. Initial draft: T05.
Sources consolidated: `docs/research/vibe-harness.md` (T01),
`docs/research/acp-protocol.md` (T02),
`docs/research/community-implementations.md` (T03),
`docs/research/tui-stack.md` (T04), plus the source files cited below.

## 1. What this program is

A standalone TypeScript terminal application that acts as an ACP v1 client to
the official Mistral Vibe harness, `vibe-acp`, spawned as a subprocess over
stdio. It is a client plus a UI and nothing else:

- no agent loop, no tool implementations, no model routing;
- no direct calls to any Mistral API host, enforced at build time (section 10.4);
- no reading, copying, logging or duplicating Vibe credentials (`~/.vibe`,
  keyring, `.env`, env secrets);
- no terminal multiplexing tricks: `vibe-acp` owns the protocol session and the
  screen belongs to this client.

The ACP layer (process, acp, session, state, permissions) is UI-independent and
testable headless. The TUI renders an immutable view model. The same ACP layer
is exposed as `src/vibe/index.ts` and consumed a second time by the OpenCode
plugin in `opencode-plugin/` (section 2.1).

Mistral documents ACP integration of this harness with third-party IDE clients
(https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides). This client uses
only that documented interface.

## 2. Component map (11 components)

| # | Component | Real location | Owns |
|---|---|---|---|
| 1 | CLI entry / args / composition | `src/cli/` (`main.ts`, `args.ts`, `check.ts`, `app-root.tsx`), `src/app.ts` | argv parsing, mode selection (`tui` / `--check`), absolute project dir, object graph, exit codes |
| 2 | vibe-acp process manager | `src/process/` | discovery, spawn with arg arrays, stdio pipes, stderr capture, shutdown ladder, orphan guards |
| 3 | ACP client | `src/acp/client.ts`, `src/acp/registry.ts` | SDK `client()` app, `ndJsonStream`, initialize handshake, capability ledger, typed requests/notifications, reverse-request registry |
| 4 | Session manager | `src/session/` (`manager.ts`, `types.ts`) | `session/new`, `prompt`, `cancel`, capability-gated `load`/`list`/`close`, replay routing |
| 5 | Filesystem methods | `src/acp/fs.ts`, `src/acp/path-guard.ts` | `fs/read_text_file`, `fs/write_text_file`, root jail, symlink-safe resolution, size caps |
| 6 | Terminal methods | `src/acp/terminal.ts` | `terminal/create|output|wait_for_exit|kill|release`, byte-capped output, process-group kill |
| 7 | Permission manager | `src/permissions/` | pending queue, ask-first policy, dynamic option ids, timeout deny, cancel-all |
| 8 | Event / state manager | `src/state/`, `src/core/state.ts` | pure `SessionUpdate` reducer, unknown-variant audit, subscription for the TUI |
| 9 | TUI | `src/tui/`, `src/cli/app-root.tsx` | Ink shell (header, input, status bar, permission prompt, resize) and conversation rendering |
| 10 | Config manager | `src/config/`, `src/core/config.ts` | platform config dir outside `~/.vibe`, strict schema, load/save |
| 11 | Logging / diagnostics | `src/logging/` | file-only sink, levels, redaction, rotation |

### 2.1 Shared facade and two consumers (added 2026-11-24)

The ACP core is consumed through one Ink-free facade, `src/vibe/index.ts`
(`createVibeAgent`, `VibeAgent`, `installReapOnlyGuard`), exported as
`opencode-acp-client/vibe` (`dist/vibe/index.js`). Two consumers share it:

| Consumer | Entry point | Uses the facade for |
|---|---|---|
| A. Standalone CLI / TUI | `src/cli/main.ts`, `src/app.ts` | process, ACP, session, state and permissions; Ink renders the store |
| B. OpenCode plugin | `opencode-plugin/src/index.ts`, tool `delegate_to_mistral_vibe` | one subprocess plus one ACP session per tool call, a `ctx.permission.assert` bridge and `context.progress({ status })` |
| C. OpenCode provider plugin | `opencode-vibe-provider/src/index.ts`, provider `vibe-agent` | throwaway discovery session (model/thinking choices, 6 h catalogue cache, `_meta.thinking_levels`, models.dev output limits), then persistent subprocess plus ACP session per OpenCode session with incremental delivery, `/compact` mirroring of host checkpoints, title hook, idle retirement + `session/load` resume, reasoning/tool/plan streaming, occupancy usage + spend tracking, generation routing across plugin reloads, a permission bridge, `vibe-agent.json` settings with file-only security keys, and diagnostics RPC/log; see `docs/vibe-provider.md` and `docs/implementation-roadmap.md` |

`opencode-plugin/` is a separate private package (`opencode-vibe-delegate`) with
its own `package.json`, `package-lock.json`, build and vitest suite; it depends
on the root through `file:..`. The root package's dependencies, `bin` and CLI
behaviour are unchanged. Operator documentation:
`docs/opencode-plugin.md`; trust boundary: `docs/plugin-security.md`.
`opencode-vibe-provider/` is a second separate private package
(`opencode-vibe-provider`, provider id `vibe-agent`) with the same shape,
consuming the facade for model discovery and per-call language-model
execution; operator documentation: `docs/vibe-provider.md`.

Import direction: the facade imports `core`, `logging`, `config`, `process`,
`acp`, `session`, `state` and `permissions`, and nothing from `src/tui/` or
`src/cli/`. ESLint carries mandate rules only (no import-direction rules), so
`tests/unit/vibe-imports.test.ts` (BFS over static and dynamic imports) is the
sole automated enforcement, and it covers both `src/tui/` and `src/cli/`.

Exit guards are split by consumer: consumer A keeps `installExitGuards` in
`src/cli/main.ts` (signal handlers, shutdown ladder, `process.exitCode`). The
plugin must not touch host signal handling or the host exit code, so it
registers only `installReapOnlyGuard` (`src/process/manager.ts:245-276`): one
`process.on("exit")` listener that SIGKILLs live child trees, removed when the
plugin unloads. No plugin code registers a signal handler or writes
`process.exitCode`.

### 2.2 Vibe live activity (added 2026-11-25)

Real-time visibility into a delegation inside the OpenCode TUI. The surface is
additive: the tool, result schema, permission bridge and consumer A behave as
before (the only existing-code change is the adjudicated neutral `Reasoning`
status line in `opencode-plugin/src/progress.ts`).

| Piece | Location | Owns |
|---|---|---|
| Core activity emitter | `src/vibe/activity.ts`, wired in `src/vibe/index.ts` (`onActivity`, `invocationId`) | ACP `session/update` -> 25-type `ActivityEvent` union, sanitize layer 1, post-terminal drop flag |
| Plugin dual entries | `opencode-plugin/package.json` `exports { ".": "./dist/index.js", "./tui": "./dist/tui/index.js" }` | server entry: tool + RPC registration; TUI entry: slot, keymap layer, RPC client, panel |
| RPC contract | `opencode-plugin/src/rpc.ts` | id `opencode-acp-client.vibe-activity`: `listInvocations`, `getSnapshot`, `getEventsAfter`, `getLatestState`, `handshake`, event `activity`; plain JSON-Schema literal, type-only SDK import, zero runtime imports; `oneOf` ordered hottest-first (section 2.4) |
| Bounded store + publisher | `opencode-plugin/src/activity/` (`store.ts`, `publisher.ts`, `sanitize.ts`, `session.ts`) | 200 events/invocation, 15 min closed retention, 50 invocations, 32 MiB (estimate-based accounting, section 2.3), layer-2 sanitize, 75 ms coalescing (assistant text joined once at flush, usage and per-call tool updates last-wins; section 2.4), FIFO with final flush |
| TUI panel | `opencode-plugin/src/tui/` (`index.ts`, `client.ts`, `model.ts`, `view.ts`, `panel.tsx`) | subscribe-then-snapshot replay, batched and lazy for closed non-selected invocations (section 2.4), dedupe by `(invocationId, seq)`, auto-open once per matching session, read-only rendering |

Data flow: facade `onActivity` -> plugin wiring (tags) -> layer-2 sanitize
(full pass, or rebuild plus caps for an event the facade marked) ->
store append (`seq` before emit) -> publisher -> `registration.events.emit` ->
bus type `rpc.opencode-acp-client.vibe-activity.activity` -> TUI client ->
`session.panel`. The store lives in the server plugin process; a TUI reload
recovers via snapshot plus replay. Nothing is written to disk; the TUI entry
imports no facade, no process module and no network module, so it cannot spawn
Vibe.

Import direction is unchanged: `src/vibe/activity.ts` imports core, logging,
acp and state only, and `tests/unit/vibe-imports.test.ts` (BFS from
`src/vibe/index.ts`) remains the sole automated enforcement of the
TUI/CLI-free direction for `src/vibe/**`. Operator documentation:
`docs/vibe-live-activity.md`; security: section 9.6 and `SECURITY.md`.

### 2.3 Activity pipeline: one sanitize pass and bounded work (added 2026-12-06)

Plan `docs/plan/20261206-plugin-perf-fixes/plan.yaml` (S1-S3). The broadcast
contract is unchanged: no field, type, cap or redaction rule moved in
`opencode-plugin/src/rpc.ts` (section 2.4 reorders the `EVENT_VARIANTS` entries
without changing any of them), and every string on the wire is still stripped,
redacted and capped before `emit`.

**Layer 1 covers the identifier fields.**

- Layer 1 (`src/vibe/activity.ts`) now sanitizes the fields it used to pass
  through raw: the ACP `sessionId` at `ACTIVITY_CAPS.sessionId` (256 chars,
  `activity.ts:23-41`, used at `:338-345` for `session_created` and `:495-499`
  for mapped updates), `stopReason` (`:396`), `signal` (`:422-432`),
  `requestId` (`:458`, `:756`) and `toolCallId` (`:520-524`, `:635-639`), the
  latter four at the 200-character title cap. Those caps are the layer-2 caps
  for the same fields (`LAYER2_CAPS`,
  `opencode-plugin/src/activity/sanitize.ts:34-58`), so re-applying layer 2 to
  that output changes nothing; `tests/unit/vibe-activity-sanitize.test.ts`
  asserts each identifier field equals what layer 2 computes from the same raw
  value over an adversarial corpus (ANSI/OSC/CSI, CRLF, C0/C1, secrets,
  300-character ids, surrogate pairs) and leaves benign ids byte-identical.
- `ActivityEmitter.emit()` tags the event it sinks with one non-enumerable
  symbol property (`LAYER1_SANITIZED_KEY`, `activity.ts:240-262`). The value is
  a second registry symbol, not `true`, so an injected look-alike marker is not
  trusted; spread, `Object.assign` and `JSON.stringify` drop the marker, so a
  copy of an event is never trusted either.
- The marker is attached in exactly one place: the root facade's `emit()`.
  `store.append` never sets it, and the plugin-synthesized terminal events of
  `opencode-plugin/src/activity/session.ts` never carry it, so those always take
  the full layer-2 pass.
- Layer 2 (`opencode-plugin/src/activity/sanitize.ts`) rebuilds every event
  field by field from the declared union, never from a spread of the input
  (`rebuildActivityEvent`, `:182`). A marked event with no caller-supplied
  redactor only runs the caps (`capOnlyText`, `:152`); an unmarked event, and
  any call with a custom redactor, runs the full strip/redact/cap pass
  (`sanitizeActivityEvent`, `:161`).
- The wire event is rebuilt once more from declared fields only: `taggedWire`
  (`store.ts:529`) copies the members of `DECLARED_WIRE_FIELDS` (`:496`) and
  then the record's own `invocationId`, `opencodeSessionID` and `seq`, so an
  unknown property or the marker cannot reach the broadcast.
- Equivalence guarantee, by tests not by comments:
  `opencode-plugin/tests/unit/sanitize.test.ts` runs a per event type x wire
  field adversarial corpus (ANSI/OSC/CSI, CRLF, C0/C1 controls, env secrets,
  `Bearer`, `sk-` keys, long hex, surrogate pairs at the caps, oversized
  fields, unknown properties and a forged marker) through both paths and
  asserts byte-identical output plus "no escape sequence or secret fragment";
  `tests/unit/vibe-activity-sanitize.test.ts` covers layer 1 and the marker;
  `opencode-plugin/tests/unit/store.test.ts` pins that the store applies no
  marker itself, rejects a forged one on unsanitized content, and emits the
  same wire bytes for a marked and an unmarked event. The marker never appears
  on the wire.
- Redaction cost (`src/logging/redact.ts:14-32` for the rules and `:57-59` for
  the cache bounds): the four default patterns are
  combined into one alternation used as a match gate (one scan when nothing
  matches), the env-secret pass is skipped when no secret was collected and
  probes with `includes` before allocating, and short strings (<= 256 chars) are
  memoized in a cache capped at 512 entries with oldest-first eviction
  (`REDACTION_CACHE_MAX_ENTRIES`). `tests/unit/logging.test.ts` pins identical
  output, the empty-env short circuit, cache hits and the entry cap.

**Store byte accounting (S2).**

- The 32 MiB budget (`DEFAULT_MAX_TOTAL_BYTES`) is accounted by
  `estimateWireBytes` (`store.ts:569`), an O(fields) upper bound with no
  serialization: keys, quotes, separators, numbers, booleans and `null` are
  exact, a printable-ASCII string is exact (length + 2), and any other string is
  bounded by 3 bytes per UTF-16 unit, or 6 when a unit serializes as `\uXXXX`.
- The estimate is never below the serialized size (test-pinned), so the budget
  is never exceeded in exact terms. `Buffer.byteLength(JSON.stringify(event))`
  runs only at or above a quarter of the budget (8 MiB): crossing that threshold
  re-measures the retained events, accounting stays exact until evictions bring
  the total below half of it (the band stops a flapping switch), and then
  estimates take over again (`settleAccountingMode`, `store.ts:419`).
  `exactMeasurementCount` (`:173`) stays 0 while the total is below the
  threshold, and `store.test.ts` pins that, the upper bound over the corpus, and
  a full recomputation after forced evictions.

**Diff line counting (S3).**

- `countChangedLines` (`src/state/segments.ts:159`) returns 0/0 for an unchanged
  pair without running the Myers diff, after `sameText` (`:139`) proves
  equality: length, then a 32-bit FNV-1a pre-filter over UTF-16 code units
  (`hashText`, `:118`), then exact string equality. An edit tool re-sends one
  cumulative diff per update, so an unchanged pair is the common case.
- The hash choice is documented at `hashText`: one forward pass, no allocation,
  no dependency, and `Math.imul` keeps the multiply in 32-bit integer math so
  the value is engine- and platform-independent. A collision only costs the
  exact comparison, so a changed text is never treated as unchanged;
  `tests/unit/state.test.ts` pins a self-verifying collision fixture (same
  length, different content, equal hash) that is still counted.
- `buildDiff` (`src/vibe/activity.ts:930`) caps both diff sides at
  `ACTIVITY_CAPS.diff` before any line counting, so counting is bounded on an
  oversized cumulative diff. The rendered (already capped) text is unchanged;
  when two raw texts differ only past the cap, the counts follow the capped text
  that is displayed.
- The plugin run log applies the same gate before `countLineDelta`
  (`sameDiffText`, `opencode-plugin/src/result.ts:543`; an absent `oldText` is
  the empty text). Stored line-delta fields are identical whenever counting ran
  and 0/0 when `newText` did not change. `opencode-plugin/tests/unit/result.test.ts`
  pins the skip, the same-length changed case and the collision case.
- Coverage of the whole path: the `storm` scenario of
  `tests/fake-agent/fake-agent.mjs` (one `tool_call` plus 40 cumulative
  `tool_call_update` diffs, every fourth unchanged) drives the fake-agent e2e
  test "activity e2e: tool_call_update diff storm" in
  `opencode-plugin/tests/integration/e2e-activity.test.ts`.

### 2.4 Plugin pipeline hot paths (added 2026-12-06)

Plan `docs/plan/20261206-plugin-perf-followups/plan.yaml` (F4-F7). Nothing on
the wire moved: no field, type, cap, redaction rule or sanitize step changed,
and the broadcast is still fully sanitized and redacted before `emit`. The four
changes below only remove work the previous implementation spent per emit, per
chunk, per dropped status and per replayed invocation.

**F4a: hottest-first `oneOf` order (reordering only).**

- `EVENT_VARIANTS` (`opencode-plugin/src/rpc.ts:159`) now lists
  `assistant_chunk`, `tool_updated` and `usage_updated` first; the other 22
  variants keep their previous relative order.
- Every variant object is byte identical and the declared type set is unchanged
  (25 types), so this is not a wire-contract change: JSON Schema `oneOf`
  validation is order-independent, and the order only decides which branch the
  host validator tries first on every emit.
- `opencode-plugin/tests/unit/rpc.test.ts` passes unedited, because it compares
  type sets. The order itself is pinned by "lists the three hottest variants
  first and the rest in their locked order"
  (`opencode-plugin/tests/unit/publisher.test.ts:622`), and the "reordering
  only, byte-identical variants" property is asserted from the `git diff` of
  `src/rpc.ts` in the task gate.

**F4b: per-call `tool_updated` coalescing.**

- `publish` routes `tool_updated` to `bufferTool`
  (`opencode-plugin/src/activity/publisher.ts:190`) instead of emitting it
  immediately. Consecutive updates of the same `(invocationId, toolCallId)`
  merge last-wins inside the 75 ms window; a different `toolCallId` is a
  separate entry, and `flush` (`:154`) emits the buffered entries in arrival
  order.
- The default case of `publish` still flushes the buffered groups before an
  immediate event, so buffered tool progress stays ahead of the terminal event
  that closes the invocation ("flushes buffered tool updates ahead of a
  following terminal event").
- Only the broadcast is coalesced. The store keeps every appended update, so a
  `getSnapshot`/`getEventsAfter` replay still returns the full per-update
  sequence; the fake-agent e2e test "keeps a cumulative diff flood ordered,
  correct and bounded" reads the uncoalesced flood from the store for the
  per-update diff invariants and pins the coalesced count on the broadcast.

**F5/F3: join-at-flush and the merged-delta cap.**

- `bufferText` (`:176`) pushes each delta onto a `chunks` array of the pending
  group instead of concatenating onto the previous wire string, so a window of N
  chunks costs one join instead of N concatenations; `flushEvent` (`:87`) joins
  once and emits the byte-identical concatenation ("emits the exact
  concatenation of the window once").
- The merged delta is re-sanitized as a whole and only the redacted result is
  capped by `truncateSurrogateSafe` at `LAYER2_CAPS.text` (4000, the same value
  as the schema `maxLength`, `rpc.ts:31`), so a long cumulative stream produces
  one in-cap `assistant_chunk` instead of a payload the host schema rejects.
- The order is security-critical: `sanitizeActivityText(merged, merged.length)`
  runs on the FULL merged text first, so redaction sees a secret that only
  exists across two deltas, and the cap is applied to the redacted result
  afterwards. A cap first could cut the secret in half and leave both halves in
  the output ("redacts the full merged text before capping it", "leaks no key
  fragment when the cap lands inside a split secret").

**F6: the progress status line is normalised only when it is sent.**

- `offer` (`opencode-plugin/src/progress.ts:105`) runs the cheap drops before
  `oneLine` (`:231`, two regex passes plus truncation): the immediate/phase
  decision, the repeat check against the newest deferred or dropped raw text,
  and the allocation-free length pre-check `wouldDrop` (`:246`) that keeps a
  candidate whose status would be dropped from displacing one still worth
  sending. An immediate send normalises exactly once; a deferred candidate keeps
  its raw text and is normalised by the trailing flush.
- Observable behavior is unchanged: the sequence of `sink.progress` calls, the
  trailing timer schedule and the `{ status }` payload are identical to the
  previous implementation, pinned by a frozen pre-change reference over a
  scripted and a randomized corpus, plus the hot-path pins "spends no
  normalisation on a burst of identical raw chunks" and "normalises one
  candidate per window instead of every deferred chunk"
  (`opencode-plugin/tests/unit/progress.test.ts`). `finish()` still forces the
  final status, and a throwing or rejecting sink still never propagates.

**F7: batched, partly lazy hydration.**

- `hydrate` (`opencode-plugin/src/tui/client.ts:390`) walks the summary list in
  batches of `HYDRATE_CONCURRENCY` (`:61`, value 6), so up to six
  `getSnapshot` round trips overlap and 50 invocations cost at most 9 rounds
  instead of 50 serial ones. Per-invocation ordering is unchanged: each
  invocation sorts and applies its own events by `seq`.
- Every landed hydration marks the invocation hydrated, merges its buffered live
  events (`flushPending`) and calls `scheduleNotify` (`:156`), so the panel
  repaints progressively through the same coalescer as the live path instead of
  once after the last round trip.
- `hydrateOne` (`:336`) skips the full replay for a closed invocation that is
  neither the manual selection nor the default selection target
  (`replayTargetId`, `:254`): it calls `ensureModel` only, with no `getSnapshot`
  and no `getEventsAfter`. That invocation still renders in the selector list
  (from its summary), is still marked hydrated, and still applies later events,
  so selecting it shows its current state. The selection target and every
  running invocation always get the full replay.
- The end state equals the serial implementation's state for the same summaries
  and events, pinned by the "bounded hydration (perf F7)" suites of
  `opencode-plugin/tests/unit/tui/client.test.ts` (concurrency cap, incremental
  notify, skipped replay, selected replay, serial-state equality, buffered live
  events merged in `seq` order, dispose mid-hydration with a single
  unsubscribe).

## 3. Architecture diagram

```
+--------------------------------------------------------------------------------------+
| (1) CLI ENTRY / ARGS / COMPOSITION          src/cli/**   package.json bin:            |
| argv: [projectDir] [--check] [--vibe-acp <path>] [-- <agent args>] [-h|--help]         |
|       [-V|--version]                                                                  |
| resolve projectDir to an absolute realpath; mode = tui | check; exit 0/1/2            |
| bin launcher (bin/opencode-acp-client.js) selects 3 when dist/ is missing             |
+----------------+--------------------------------+-----------------------------------+
                 |                                |
                 | config load / overrides        | open file log early (before spawn)
                 v                                v
  +-------------------------------+   +------------------------------------------------+
  | (10) CONFIG MANAGER           |   | (11) LOGGING / DIAGNOSTICS                     |
  | src/config, src/core/config   |   | src/logging                                    |
  | platform config dir only:     |   | file-only sink (<configDir>/logs/app.log):     |
  |  linux  $XDG_CONFIG_HOME/...  |   | levels, 1 MiB rotation, redaction before       |
  |  macos  ~/Library/Application |   | serialization; stderr tap from (2); never fd1  |
  |         Support/...           |   +-----------------------+------------------------+
  |  win32  %APPDATA%/...         |                           ^
  | strict zod schema: exePath,   |                           | log records
  | extraArgs, theme, logLevel,   |                           | from every module
  | permissionPolicy, timeouts,   |                           |
  | optional projectDir           |                           |
  | never opens ~/.vibe/keyring   |                           |
  +---------------+---------------+                           |
                  | exePath, args, permission policy          |
                  v                                           |
  +-------------------------------+                           |
  | (2) PROCESS MANAGER           |                           |
  | src/process                   |                           |
  | discover(): config -> PATH    |                           |
  |   -> known locations          |                           |
  | spawn(exe, argv[]) shell:false|                           |
  | stdout reserved for protocol  |                           |
  | stderr -> 64 KiB tail + log   |                           |
  | shutdown ladder + tree kill   |---------------------------+
  +---------------+---------------+                |
                  |                               |
     stdin: NDJSON (client -> agent)  ^           | stderr
     stdout: NDJSON (agent -> client) |           v
                  v                               |
+-----------------------------------------------------------------------------------+
|  vibe-acp SUBPROCESS  (official Mistral Vibe harness, unmodified, no args required) |
|  stdin  <- JSON-RPC 2.0 requests + notifications, newline-delimited UTF-8          |
|  stdout -> JSON-RPC only. Never human text, never logs.                            |
|  stderr -> diagnostics; captured by (2), written by (11), never parsed as protocol |
+-----------------------------------------+------------------------------------------+
                                          | bytes (NDJSON, multi-MB lines possible)
                                          v
+----------------------------------------------------------+  +---------------------+
| (3) ACP CLIENT                                  src/acp   |  | (5) FS METHODS      |
|                                                          |  | src/acp/fs          |
|  acp.client({ name })                                    |  |                     |
|    .onRequest / .onNotification                          |  | fs/read_text_file   |
|    .connect(acp.ndJsonStream(                            |<-+ fs/write_text_file  |
|        Writable.toWeb(child.stdin),                      |  |                     |
|        Readable.toWeb(child.stdout)))                    |  | root-set check +    |
|                                                          |  | realpath containment|
|  - initialize: protocolVersion 1, clientCapabilities      |  | -32602 on escape,   |
|    fs + terminal only, clientInfo                        |  | missing file or     |
|  - capability ledger (agent caps -> feature gate)        |  | size overflow       |
|  - typed request() / notify() to the agent               |  |                     |
|  - reverse router:                                       |  +----------+----------+
|      fs/*            -> (5)                               |             ^
|      terminal/*      -> (6)                               |             |
|      request_permission -> (7)                            |             |
|      elicitation/create -> -32602 (not advertised)        |             |
|      anything else    -> -32601 (never silence)           |             |
+----+--------------------------------+--------------------+             |
     |                                |                                  |
     | session/update notifications    | handles return to (3) via SDK    |
     | (all 19 v1 variants handled;    | handler promise                  |
     | unknown tag -> audit list)      v                                  |
     v                                v                                  |
+------------------------------+   +-----------------------------+        |
| (4) SESSION MANAGER          |   | (6) TERMINAL METHODS        |        |
| src/session                  |   | src/acp/terminal            |<-------+
|                              |   |                             |
| newSession(cwd absolute)     |   | terminal/create (no PTY,    |
| prompt(text)                 |   |   argv array, cwd jailed)   |
| cancel()                     |   | terminal/output (256 KiB    |
| load/list/close ONLY if the  |   |   buffer, outputByteLimit)  |
| agent advertised them        |   | terminal/wait_for_exit      |
| routes updates to (8)        |   | terminal/kill (group)       |
|                              |   | terminal/release (kill +    |
|                              |   |   invalidate, idempotent)   |
+--------------+---------------+   +-----------------------------+
               |
               | session updates / prompt result / lifecycle
               v
+------------------------------+   +-----------------------------+
| (8) EVENT / STATE MANAGER    |   | (7) PERMISSION MANAGER      |
| src/state, src/core/state    |   | src/permissions             |
|                              |   |                             |
| reduceSessionUpdate(state,   |   | FIFO pending queue          |
|   update) -> ViewState pure  |   | default: ask                |
| never throws; unknown tag -> |   | dangerous/session-wide never |
| unknownUpdates audit list    |   | auto-approved               |
| no import of src/tui         |   | option ids read from agent  |
| caps: text 100k, output 8k,  |   | 5 min timeout -> deny       |
| 500 finalized messages       |   | cancelAllPending() on cancel|
+--------------+---------------+   +--------------+--------------+
               |                                  ^
               | snapshot + subscribe             | answer(id, optionId | cancelled)
               v                                  |
+----------------------------------------------------------------------------+
| (9) TUI   src/tui + src/cli/app-root.tsx   (Ink 6 + React 19)              |
|                                                                            |
|  shell/  header: app | agent name+version | connection | project dir       |
|          multiline InputBox (Enter newline, Ctrl+S send everywhere,        |
|            Ctrl+Enter send on Kitty terminals, Esc cancel, Ctrl+C clear,   |
|            Ctrl+Q quit)                                                    |
|          StatusBar: activity, session, shortcuts; resize handling          |
|  conversation/  <Static> finalized messages, live tail for streaming       |
|  shell/PermissionPrompt  inline prompt; resolves (7) without blocking      |
|  shell/plain.ts  non-TTY / non-ANSI fallback: one status line per change   |
|                                                                            |
|  intents out: onSubmit(text) | onCancelTurn() | onQuit()                   |
+----------------------------------------------------------------------------+
```

Read the diagram as three columns: the left spine is lifecycle and
configuration, the middle column is the wire (process, ACP, session, state), the
right column is agent-initiated work (fs, terminal, permission) plus rendering.
Handlers (5)(6)(7) return their results up to (3) through the SDK handler
promise; there is no second channel.

## 4. Data flow

### 4.1 Startup (interactive)

1. (1) parses argv, resolves `projectDir` to an absolute realpath (a missing
   or non-directory path is a usage error, exit 2), loads config via (10), opens
   the log file via (11).
2. (2) resolves the executable: config `exePath` -> `PATH` -> known install
   locations (`src/process/discovery.ts`).
3. (2) spawns `spawn(executable, args, { cwd, env, shell: false, stdio:
   ["pipe","pipe","pipe"] })`. The env is an allowlist plus explicit overrides
   (`src/process/env.ts`). stderr is drained into a 64 KiB tail and the log.
4. (3) builds `acp.ndJsonStream(Writable.toWeb(stdin), Readable.toWeb(stdout))`,
   registers reverse handlers, then sends `initialize` with `protocolVersion: 1`,
   `clientInfo`, and only the capabilities backed by handlers. A non-1 answer
   closes the connection with a `ProtocolError`.
5. (7) registers `session/request_permission` after the client starts, so the
   last registration wins over the client's fail-closed default
   (`src/app.ts:399`).
6. (4) creates a session with `cwd = projectDir` (absolute).
7. (9) selects the renderer, then renders the header from the capability
   ledger and connection state. Ink starts only when `selectRenderMode`
   returns `ink`: both streams are TTYs and the console honours ANSI
   erase/cursor redraws (or `tuiMode` forces `ink`). Every other outcome uses
   `shell/plain.ts` status lines (`src/app.ts:58-67`, `src/app.ts:259-279`,
   `src/tui/shell/plain.ts:48-58`).

### 4.2 Startup (`--check`, non-billable)

Same discovery and handshake steps, then print the negotiated protocol version,
agent info, agent capabilities, advertised client capabilities, supported
features and auth methods, then run the shutdown ladder
(`src/cli/check.ts:78-205`). `--check` never calls `session/new`, never sends
`session/prompt`, never authenticates, and is bounded by a 15 s timeout
(`DEFAULT_CHECK_TIMEOUT_MS`). Integration tests assert the zero-prompt property
from the fake agent's request log.

### 4.3 Prompt turn

1. (9) submits text -> (4) `prompt(text)`.
2. (3) delivers `session/update` notifications in arrival order.
3. (4) routes each update to (8) and filters by active session.
4. (8) produces a new immutable `ViewState`: append text deltas, upsert tool
   calls by `toolCallId`, replace plan blocks, replace the ephemeral usage
   status (`usage:current`) instead of appending one line per report, and
   record session info.
5. (9) re-renders the live tail; finalized messages move into `<Static>` once.
6. The turn ends when the prompt response resolves with `stopReason`; (8)
   finalizes the tail, records the prompt-response `usage` when present, and
   records a system row for non-`end_turn` stops.

### 4.4 Reverse request (agent -> client)

1. Agent sends `fs/read_text_file`, `terminal/create`,
   `session/request_permission`, `elicitation/create`, or an unknown method.
2. (3) dispatches to the registered handler: (5), (6), (7), the
   elicitation handler, or the `"*"` fallback which returns `-32601`.
3. (5)/(6) validate the path/command against the project root set at the time
   of use and perform the I/O; failures throw `RequestError` (`-32602` for a
   rejected path, `-32002` for an unknown terminal).
4. (7) enqueues a permission, publishes it, and awaits the user. On
   `session/cancel` or shutdown it answers every pending request as `cancelled`
   (a deny on the vibe side).
5. No reverse request is left unanswered: a result or an explicit error is
   always returned, otherwise the agent would deadlock.

### 4.5 Cancel

(9) `onCancelTurn` -> (4) sends the `session/cancel` notification and waits up
to 5 s for the prompt to settle -> (7) answers all pending permissions with
`cancelled` -> (8) marks unfinished tool calls cancelled -> the prompt resolves
with `stopReason: "cancelled"`.

### 4.6 Teardown

`quit()` resolves the app's `done` promise and runs (`src/app.ts:307-361`):
permissions `cancelAllPending("shutdown")` -> session shutdown (gated
`session/close`, then client close) -> process shutdown ladder -> confirm exit
or force-kill the tree -> store marked closed -> logger flush. The ladder is
idempotent and bounded.

## 5. Locked decisions

| Decision | Locked value | Justification |
|---|---|---|
| Runtime | Node >= 20, ESM (`"type":"module"`, tsconfig `NodeNext`) | verified Node 20.19.2; the ACP SDK, Ink 6 and marked are ESM-only |
| Distribution | npm `bin` -> `dist/cli/main.js`; a separate `bin/opencode-acp-client.js` launcher reports a missing build with exit 3 | simplest cross-platform channel; Node SEA on v20 is experimental and CJS-main only |
| TUI library | `ink@^6.8.0` + `react@^19` (installed 6.8.0 / 19.3.1) | Ink 6 supports Node >= 20; Ink 7+ requires Node >= 22 |
| TUI library rejected | OpenTUI (`@opentui/core`) | requires Bun or Node >= 26 with experimental FFI |
| ACP SDK | `@agentclientprotocol/sdk@^2.9.1` + peer `zod@^3.25` | published 2026-11-21; `client()` API; connection classes removed in 2.x |
| Transport | `acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))` | no `StdioClientTransport` in 2.x; matches the SDK examples |
| Markdown | `marked@^12` + `marked-terminal@^7` | marked-terminal 8 requires Node >= 22 |
| Code highlight | `emphasize@^7` | no engines cap; ANSI output via highlight.js |
| Diffs | `diff@^9` | line diffs for tool-call diff content |
| Tests | `vitest` unit + integration, fake ACP agent in `tests/fake-agent` | fake agent gates development before any real Vibe session |
| Lint | ESLint 9 flat config | carries the import/shell/network mandate rules |
| Subprocess | `node:child_process` `spawn` with arg arrays only, `shell: false` | no shell interpolation, no command-injection surface |
| TypeScript | `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals/Parameters`, `verbatimModuleSyntax` | strictness is a project rule (`tsconfig.json`) |

Runtime dependency allowlist (`scripts/audit-mandate.mjs:68-88`): SDK, zod, ink,
react, marked, marked-terminal, emphasize, diff. Explicitly not allowed:
`@mistralai/*`, LLM/HTTP SDKs, keytar/keyring/libsecret, native addons.

## 6. File layout (actual)

```
opencode-acp-client/
  package.json                 name, bin, engines.node >= 20, type: module
  package-lock.json            committed exact pins
  tsconfig.json                strict, NodeNext, noUncheckedIndexedAccess, noEmit
  tsconfig.build.json          emits src/ -> dist/
  eslint.config.mjs            flat config + mandate rules
  vitest.config.ts             30 s timeouts, passWithNoTests
  bin/
    opencode-acp-client.js     optional launcher -> dist/cli/main.js (exit 3 if missing)
  scripts/
    audit-mandate.mjs          source scan + manifest/allowlist audit
  src/
    app.ts                     composition root: start/stop, renderer selection
    cli/
      main.ts                  entry, mode dispatch, version, exit codes
      args.ts                  argv parser, usage text, env override
      check.ts                 --check handshake diagnostic
      app-root.tsx             Ink root (store subscription, intents)
    core/                      shared types, no I/O
      types.ts                 ids, AgentInfo, StopReason, Usage, Unsubscribe
      state.ts                 view model (section 8)
      errors.ts                AppError hierarchy and JSON-RPC mapping helpers
      capabilities.ts          AgentFeature union, ledger types
      config.ts                strict config schema and defaults
      logging.ts               Logger/Redactor interfaces, LogLevel
      permissions.ts           pending permission and outcome types
      process.ts               ProcessHandle, ShutdownOptions, ProcessManager
      transport.ts             transport interface (requests/notifications)
      index.ts                 barrel
    process/
      discovery.ts             config -> PATH -> known locations
      discover.ts              re-export shim
      manager.ts               ProcessManager: resolve, spawnAgent, shutdownAll, signals
      handle.ts                one child: pipes, stderr capture, shutdown ladder
      kill.ts                  process-group kill, taskkill /T /F
      env.ts                   child env allowlist
      stderr.ts                64 KiB ring buffer, line cap
      platform.ts              platform detection
      index.ts                 barrel
    acp/
      client.ts                SDK client, initialize, ledger, reverse router
      registry.ts              reverse-request registry (-32601 default)
      fs.ts                    fs/read_text_file, fs/write_text_file (1/5 MiB caps)
      path-guard.ts            root set, realpath containment, -32602 errors
      terminal.ts              terminal/* lifecycle, 256 KiB buffers
      index.ts                 barrel
    session/
      manager.ts               newSession, prompt, cancel, load/list/close, shutdown
      types.ts                 SessionHandle, PromptResult, AuthError, SessionError
      index.ts                 barrel
    state/
      store.ts                 StateStore: snapshot, applyUpdate, subscribe
      reducer.ts               pure reducers for all 19 update variants
      segments.ts              text/tool-call segment helpers and caps
      unknown.ts               unknown-update and error audit lists
      index.ts                 barrel
    permissions/
      manager.ts               queue, answer, timeout, cancelAllPending
      policy.ts                option classification, dangerous-request detection
      types.ts                 policy and event types
      index.ts                 barrel
    tui/
      types.ts                 prop types, pure projections, render options
      shell/
        App.tsx                frame, resize, /quit
        Header.tsx
        InputBox.tsx           multiline editor and history
        StatusBar.tsx
        PermissionPrompt.tsx
        plain.ts               non-TTY / non-ANSI line output
        index.ts
      conversation/
        Conversation.tsx       <Static> history + live tail
        MessageView.tsx
        ToolCallView.tsx
        DiffBlock.tsx
        PlanBlock.tsx
        render.ts              markdown/code pipeline
        sanitize.ts            control-sequence neutralization
        marked-terminal.d.ts   local type declarations
        index.ts
    config/
      manager.ts               config.json load/save, atomic write
      schema.ts                client schema (adds optional projectDir)
      paths.ts                 platform directories, ~/.vibe guard
      index.ts                 barrel
    logging/
      logger.ts                FileLogger, rotation, NullLogger
      redact.ts                SecretRedactor
      index.ts                 barrel
    vibe/
      index.ts                 Ink-free facade: createVibeAgent, VibeAgent, installReapOnlyGuard
      activity.ts              normalized activity union, mapper, sanitize layer 1 (no thought text)
  tests/
    unit/                      one file per module
    integration/               flows against the fake agent
    fake-agent/                deterministic ACP v1 agent + README
  opencode-plugin/
    package.json               private package opencode-vibe-delegate, deps: @opencode/plugin ^2.0.0 (any OpenCode v2), file:..
                               exports "." (server) and "./tui" (activity panel)
    src/
      index.ts                 Plugin.define, tool registration, RPC registration, semaphore, reap guard
      execute.ts               execute body plus activity wiring (sanitize -> store -> publisher -> emit)
      cwd.ts, permission-bridge.ts, progress.ts, result.ts, semaphore.ts, timers.ts
      rpc.ts                   shared portable activity RPC contract (both entries)
      activity/                store.ts, publisher.ts, sanitize.ts, session.ts
      tui/                     index.ts (TUI entry), client.ts, model.ts, view.ts, panel.tsx,
                               context.ts, scroll.ts, types.ts
    tests/                     unit, fake-agent integration, headless loading suite
  docs/
    architecture.md            this file
    acp-compatibility.md       method/capability matrix
    development.md             setup, scripts, fake-agent workflow
    troubleshooting.md         failure paths and fixes
    opencode-plugin.md         plugin usage, install, result schema, limits
    plugin-security.md         plugin trust boundary, F2, bridge guarantees
    vibe-live-activity.md      live activity panel: commands, events, bounds, security, smoke test
    opencode-plugin-verify.sh  headless, env-isolated plugin-loading check
    research/                  T01-T04 reports, vibe-check-output.md
    plan/                      plan and review notes
```

Empty `.gitkeep` placeholders remain in some directories from the initial
layout; they carry no code.

## 7. Module interfaces (implemented surface)

### 7.1 Process manager (component 2)

```ts
export type Platform = "linux" | "darwin" | "win32";

export interface DiscoveryProbe { path: string; exists: boolean; executable: boolean; }
export interface DiscoveryResult {
  found: boolean;
  executablePath: string | null;
  source: "config" | "path" | "known-location";
  probes: readonly DiscoveryProbe[];
  platform: Platform;
}

export interface ProcessHandle {
  readonly pid: number;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly exited: Promise<ExitInfo>;
  readonly startupTimedOut: boolean;
  readonly running: boolean;
  onExit(listener: (info: ExitInfo) => void): Unsubscribe;
  onStderrLine(listener: (line: string) => void): Unsubscribe;
  stderrTail(maxLines?: number): readonly string[];
  waitForExit(timeoutMs?: number): Promise<ExitInfo>;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface ProcessManager {
  readonly platform: Platform;
  discover(override?: { executablePath?: string }): Promise<DiscoveryResult>;
  resolveExecutablePath(override?: { executablePath?: string }): Promise<string>;
  spawn(options: SpawnOptions): Promise<ProcessHandle>;
  shutdown(handle: ProcessHandle, options?: ShutdownOptions): Promise<ShutdownReport>;
  shutdownAll(reason?: string): Promise<void>;
  killAllSync(): number;
  installSignalHandlers(onSignal: (signal: NodeJS.Signals) => Promise<void>): Unsubscribe;
}
```

Contract notes: `spawn` requires an absolute executable and `cwd`, passes a
literal argv array, and always sets `shell: false`. posix spawns
`detached: true` and signals the group; Windows uses
`taskkill /pid <pid> /T /F`. Shutdown is memoized per child and escalates stdin
EOF -> group SIGTERM -> group SIGKILL, then sweeps the tree.

### 7.2 ACP client (component 3)

```ts
export interface CapabilityLedger {
  readonly protocolVersion: 1;
  readonly agentInfo: AgentInfo;
  readonly advertised: ClientCapabilities;
  readonly supported: ReadonlySet<AgentFeature>;
  readonly authMethods: readonly AuthMethod[];
  readonly raw: InitializeResponse;
}

export class AcpClient {
  get status(): AcpClientStatus;
  get ledger(): CapabilityLedger | null;
  get protocolVersion(): 1 | null;
  get terminalHost(): TerminalHost | null;
  get rootSet(): RootSet | null;
  supports(feature: AgentFeature): boolean;
  onUpdate(listener: (event: SessionUpdateEvent) => void): Unsubscribe;
  onUnknownNotification(listener: (event: UnknownNotificationEvent) => void): Unsubscribe;
  onDisconnect(listener: (event: DisconnectEvent) => void): Unsubscribe;
  registerRequestHandler<P, R>(method: string, handler: (params: P) => R | Promise<R>): void;
  start(): Promise<CapabilityLedger>;
  request<Result = unknown>(method: string, params?: unknown, options?: AcpRequestOptions): Promise<Result>;
  notify(method: string, params?: unknown): void;
  close(options: { reason: string; flushMs?: number }): Promise<void>;
}
```

Contract notes: advertised capabilities are exactly `fs` (read+write) and
`terminal: true` when the handlers exist; `elicitation.form` is advertised only
if an elicitation handler is supplied (none is today). `plan` is not
advertised. `supports()` reads the ledger, never the agent version. Unknown
reverse requests get `-32601`; `elicitation/create` answers `-32602` when no
handler exists.

### 7.3 Session manager (component 4)

```ts
export class SessionManager {
  get active(): SessionHandle | null;
  get sessions(): readonly SessionSummary[];
  onCancel(handler: CancelHook): Unsubscribe;
  newSession(projectDir: string): Promise<SessionHandle>;
  setModel(model: string): Promise<ConfigOption>;
  prompt(text: string, options?: PromptOptions): Promise<PromptResult>;
  cancel(expectedSessionId?: SessionId): void;
  list(options?: SessionListOptions): Promise<SessionListPage>;
  load(sessionId: SessionId): Promise<SessionHandle>;
  close(expectedSessionId?: SessionId): Promise<void>;
  shutdown(): Promise<void>;
  getSessionId(): SessionId;
}
```

Contract notes: one prompt at a time (`PromptInFlightError`); `cwd` is resolved
to an absolute realpath. `list`, `load` and `close` check the capability ledger
and throw `CapabilityError` when absent. `session/load` replays history as
`session/update`; both `-32002` and `-32602` are treated as "unknown session"
for close/load. Auth failures (`-32000`) become `AuthError` carrying the
official setup instruction; no credential is read. No local session database.
`setModel(model)` selects the model for the active session via
`session/set_config_option` (config id `model` only): the alias is validated
against the choices advertised in `session/new` (retained on the handle as a
bounded `ConfigOption.options` list, groups flattened, 256 choices max),
rejected while a prompt is in flight, and the response must confirm the new
value or the call throws `SessionError` before any prompt is sent.

### 7.4 State store (component 8)

```ts
export interface StateStore {
  readonly state: ViewState;
  getState(): ViewState;
  applyUpdate(sessionId: string, update: unknown): void;
  applyNotification(method: string, params: unknown): void;
  setConnection(status: ConnectionStatus, detail?: string | null): void;
  setSessionInfo(sessionId: string, cwd: string, title: string | null): void;
  finishTurn(stopReason: StopReason, usage?: Usage | null): void;
  cancel(): void;
  beginTurn(): void;
  reset(): void;
  subscribe(listener: (state: ViewState) => void): Unsubscribe;
}

export function reduceSessionUpdate(
  state: ViewState,
  sessionId: string,
  raw: unknown,
  options: ReduceOptions,
): ViewState;
```

Contract notes: updates are typed `unknown` on purpose; a malformed or
newer-than-SDK payload is recorded in `state.errors` / `state.unknownUpdates`
and never thrown at the caller. The reducer is pure, performs no I/O and imports
nothing from `src/tui`. Usage is an ephemeral status: a `usage_update` (or a
`notice` titled `Context usage`, which vibe sends for the same report) replaces
the single `usage:current` notice segment and sets `state.usage`; `finishTurn`
also records the prompt-response token totals. Every other `notice` stays
append-only because it is a distinct event. Caps: 100,000 chars per text
segment, 8,000 chars per tool output excerpt, 500 finalized messages, 100
unknown updates, 100 state errors.

Turn-closed gate. `cancel()` finalizes the tail as `cancelled` and closes the
turn. Real vibe 3.1.2 keeps flushing trailing `session/update` notifications
after `session/cancel` (text, `usage_update`, `tool_call_update`); applying them
would reopen a streaming tail that nothing finalizes, so the view model would
never return to idle (`docs/review/live-phase3.json` step 5). While the turn is
closed, `applyUpdate` and `applyNotification` drop `session/update` payloads
without touching state; unknown notification methods are still audited.
`SessionManager.prompt` calls `beginTurn()` before it sends
`session/prompt`, and `setSessionInfo`/`reset` clear the gate so a new or loaded
session receives its replayed updates. `finishTurn` neither opens nor closes the
gate; a cancelled turn is never double-finished because
`SessionManager.completePrompt` skips `finishTurn` when `pending.cancelled` is
set. Added in d18b70b, with regression coverage in `tests/unit/state.test.ts`
and `tests/unit/session.test.ts`.

### 7.5 Filesystem methods (component 5)

```ts
export interface RootSet { readonly roots: readonly string[]; readonly caseSensitive: boolean; }

export function buildRootSet(input: { cwd: string; additionalDirectories?: readonly string[] }): Promise<RootSet>;
export function assertReadable(rootSet: RootSet, requestedPath: string): Promise<string>;
export function assertWritable(rootSet: RootSet, requestedPath: string): Promise<string>;
export function assertDirectoryInside(rootSet: RootSet, requestedPath: string): Promise<string>;

export function createFsMethods(options: {
  rootSet: RootSet;
  maxReadBytes?: number;   // default 1 MiB
  maxWriteBytes?: number;  // default 5 MiB
}): FsMethods;
```

Contract notes: every request is re-validated at call time. Roots are realpath
resolved. A symlink that resolves outside the root is rejected. Missing writes
are allowed only when the parent directory already exists; directories are never
created. Rejections use JSON-RPC `-32602`; reads also cap file size and reject
directories. Hard links are not detectable and are not blocked (see
SECURITY.md).

### 7.6 Terminal methods (component 6)

```ts
export interface TerminalHost {
  create(params: CreateTerminalRequest): Promise<CreateTerminalResponse>;
  output(params: TerminalOutputRequest): Promise<TerminalOutputResponse>;
  waitForExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse>;
  kill(params: KillTerminalRequest): Promise<KillTerminalResponse>;
  release(params: ReleaseTerminalRequest): Promise<ReleaseTerminalResponse>;
  releaseAll(reason: string): Promise<void>;
  readonly count: number;
}
```

Contract notes: no PTY; the command is spawned with an argv array, `shell:
false`, a jailed `cwd`, and an env built from the allowlist plus validated
overrides (sensitive names such as `*KEY*`, `*TOKEN*` are dropped). Each terminal
keeps a 256 KiB buffer honoring `outputByteLimit`; truncation is explicit.
`kill` signals the process group after a 500 ms grace; `release` kills if
running, invalidates the id and is idempotent. `releaseAll` runs on close and
connection loss. Unknown ids answer `-32002`.

### 7.7 Permission manager (component 7)

```ts
export class PermissionManager {
  constructor(options?: { policy?: Partial<PermissionPolicy>; timeoutMs?: number; logger?: Logger });
  get defaultMode(): PermissionDefaultMode;   // "ask" today
  get pendingCount(): number;
  registerAsHandler(host: PermissionHandlerHost): void;
  request(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  list(): readonly PendingPermission[];
  waitForAnswer(requestId: string): Promise<PermissionOutcome>;
  answer(requestId: string, answer: PermissionAnswer): PermissionOutcome;
  cancelAllPending(reason: PermissionCancelReason): number;
  subscribe(listener: PermissionManagerListener): Unsubscribe;
}
```

Contract notes: every request is answered exactly once. With no interactive
listener the manager denies immediately. Dangerous requests (tool kinds
`execute/edit/write/delete/move`, or any session-wide/permanent grant option)
are never auto-approved. Timeout (default 300 s) answers `cancelled`, which
vibe treats as DENY. A reject option also maps to `cancelled`; option ids are
never hardcoded.

### 7.8 Config manager (component 10)

```ts
export interface ClientConfig {
  exePath: string;             // default "vibe-acp"
  extraArgs: readonly string[];
  theme: "auto" | "dark" | "light";
  permissionPolicy: "ask";     // only value today
  logLevel: "debug" | "info" | "warn" | "error";
  startupTimeoutMs: number;    // default 30_000
  requestTimeoutMs: number;    // default 120_000
  projectDir?: string;         // optional per-user default
  tuiMode?: "auto" | "ink" | "plain";  // optional renderer preference
}

export class ConfigManager {
  constructor(options?: ConfigManagerOptions);
  paths(): ConfigPaths;
  getConfig(): ClientConfig;
  get origins(): ConfigOrigins;
  validate(candidate: unknown): ClientConfig;
  load(overrides?: Partial<ClientConfig>): Promise<ClientConfig>;
  save(config: ClientConfig): Promise<void>;
}
```

Contract notes: the schema is strict; unknown keys are a `ConfigError` (exit 2).
`config.json` is written atomically with mode 0600 after validation. Paths are a
pure function of env/platform; `resolveConfigPaths` throws if the result would
be inside `<home>/.vibe`. No `.env` or keyring access exists. Today
`exePath`, `extraArgs`, `permissionPolicy`, `logLevel`, `tuiMode` and the two
timeouts affect runtime behavior; `theme` and the optional `projectDir` are
accepted by the schema but not applied by the CLI (the positional argument or
cwd wins). `tuiMode` (default `auto`) is stripped before the strict core schema
and re-attached by `toAppConfig`, because the core config does not know it.

### 7.9 Logger (component 11)

```ts
export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
  flush(): Promise<void>;
  readonly destination: string;
}
```

Contract notes: the only sink is `<configDir>/logs/app.log`, mode 0600, rotated
once at 1 MiB to `app.log.1`. Writes are synchronous so crash paths keep their
records. The logger never holds stdout/stderr and cannot write there. Every
record is redacted: `Bearer ...`, `Authorization`, `key=value` secrets, `sk-`
keys, long hex strings, and literal values of sensitive-looking environment
variables (held in memory only for scrubbing).

### 7.10 TUI boundary (component 9)

```ts
export interface TuiIntents {
  submit(text: string): void;
  cancelTurn(): void;
  quit(): Promise<void>;
}

export interface ShellAppProps {
  view: ViewState;
  conversationNode?: ReactNode;
  permissions?: PermissionPromptSource | null;
  appName?: string;
  version?: string;
  prompting?: boolean;
  onSubmit(text: string): void;
  onCancelTurn(): void;
  onQuit(): void;
  onResize?(columns: number, rows: number): void;
}
```

The Ink root (`src/cli/app-root.tsx`) reads the store with
`useSyncExternalStore` and passes the conversation node down. Components never
call the ACP client; all writes go through the composition root's intents.
Ink is imported lazily and only when `selectRenderMode` returns `ink`: stdin
and stdout must both be TTYs and the console must honour ANSI erase/cursor
redraws. `detectAnsiSupport` treats every non-win32 terminal as capable; on
win32 it needs a positive marker (`WT_SESSION`, `ANSICON`, `ConEmuANSI=ON`, or
a non-`dumb` `TERM`). A forced `tuiMode: "ink"` starts Ink regardless and logs
a warning; every other outcome goes to `plain.ts` status lines. `/quit` is
handled by the shell; Enter inserts a newline, Ctrl+S sends on every platform,
Ctrl+Enter sends where the terminal reports the Kitty CSI-u sequence, Esc
cancels a running turn or clears the draft, Ctrl+C clears, Ctrl+Q quits,
Up/Down navigate history.

### 7.11 CLI entry (component 1)

```ts
export interface CliOptions {
  readonly projectDir: string;        // absolute realpath
  readonly mode: "tui" | "check";
  readonly exePathOverride?: string;
  readonly agentArgs: readonly string[];
  readonly help: boolean;
  readonly version: boolean;
}

export function parseArgv(argv: readonly string[], env?: Record<string, string | undefined>): ParsedArgs;
export function parseArgs(argv: readonly string[], deps?: ParseArgsDeps): Promise<CliOptions>;
export function usageText(version: string): string;
export function main(argv?: readonly string[]): Promise<number>;
```

Flags: `--check`, `--vibe-acp <path>` (or `--vibe-acp=<path>`), `-- <agent
args>`, `-h/--help`, `-V/--version`. Unknown options and extra positionals are
usage errors (exit 2). Executable precedence: flag > `OPENCODE_ACP_CLIENT_VIBE_ACP`
> config > discovery. `main` returns 0 (ok), 1 (runtime/diagnostic failure),
2 (usage/config) or 3 (`NotInstalledError` when starting the TUI). The `bin/`
launcher also uses 3 when `dist/` is missing.

## 8. View-model contract (state <-> TUI)

Implemented in `src/core/state.ts`; produced by `src/state/reducer.ts`.

```ts
export type ConnectionStatus =
  | "idle" | "starting" | "initializing" | "ready" | "closing" | "closed" | "failed";

export type SegmentKind =
  | "text" | "reasoning" | "toolcall" | "diff" | "plan" | "error" | "notice" | "unknown";

export interface SegmentBase { readonly id: string; readonly kind: SegmentKind; readonly finalized: boolean; }

export interface TextSegment extends SegmentBase { readonly kind: "text"; readonly text: string; readonly truncated: boolean; }
export interface ReasoningSegment extends SegmentBase { readonly kind: "reasoning"; readonly text: string; }
export interface ToolCallSegment extends SegmentBase {
  readonly kind: "toolcall";
  readonly toolCallId: ToolCallId;
  readonly title: string;
  readonly name: string | null;
  readonly toolKind: ToolKind;
  readonly status: ToolCallStatus;
  readonly locations: readonly ToolCallLocation[];
  readonly rawInput: unknown;
  readonly outputExcerpt: string;
  readonly terminalId: string | null;
}
export interface DiffSegment extends SegmentBase {
  readonly kind: "diff";
  readonly toolCallId: ToolCallId;
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly added: number;
  readonly removed: number;
}
export interface PlanEntry { readonly content: string; readonly status: "pending" | "in_progress" | "completed"; readonly priority: "low" | "medium" | "high"; }
export interface PlanSegment extends SegmentBase { readonly kind: "plan"; readonly entries: readonly PlanEntry[]; }
export interface ErrorSegment extends SegmentBase { readonly kind: "error"; readonly code: number | null; readonly message: string; readonly fatal: boolean; }
export interface NoticeSegment extends SegmentBase { readonly kind: "notice"; readonly severity: string; readonly title: string; readonly description: string | null; }
export interface UnknownSegment extends SegmentBase { readonly kind: "unknown"; readonly tag: string; readonly raw: unknown; }

export type Segment = TextSegment | ReasoningSegment | ToolCallSegment | DiffSegment
  | PlanSegment | ErrorSegment | NoticeSegment | UnknownSegment;

export type MessageRole = "user" | "agent" | "thought" | "system";

export interface MessageEntry {
  readonly id: string;                 // agent messageId or "local:<n>"
  readonly role: MessageRole;
  readonly segments: readonly Segment[];
  readonly stopReason: StopReason | null;
  readonly createdAt: number;
}

export interface ConversationView {
  readonly finalized: readonly MessageEntry[];  // append-only -> Ink <Static>
  readonly tail: MessageEntry | null;           // at most one streaming entry
}

export interface UnknownUpdateRecord { readonly tag: string; readonly at: number; }

/** Context-window occupancy from `usage_update` (no token counts invented). */
export interface ContextUsage {
  readonly contextUsed: number;   // usage_update.used
  readonly contextSize: number;   // usage_update.size
  readonly cost: { readonly amount: number; readonly currency: string } | null;
}

/** Latest usage report: turn totals (`Usage`) or context occupancy. */
export type UsageStatus = Usage | ContextUsage;

export interface ViewState {
  readonly connection: { readonly status: ConnectionStatus; readonly detail: string | null };
  readonly agent: AgentInfo | null;
  readonly protocolVersion: 1 | null;
  readonly capabilities: CapabilityLedger | null;
  readonly projectDir: string;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: SessionId | null;
  readonly sessionTitle: string | null;
  readonly conversation: ConversationView;
  readonly toolCalls: Readonly<Record<string, ToolCallSegment>>;
  readonly plan: readonly PlanEntry[];
  readonly permissions: readonly PendingPermission[];
  readonly commands: readonly AvailableCommand[];
  readonly configOptions: readonly ConfigOption[];
  readonly usage: UsageStatus | null;
  readonly lastStopReason: StopReason | null;
  readonly unknownUpdates: readonly UnknownUpdateRecord[];
  readonly errors: readonly ErrorSegment[];
}
```

Invariants the reducer guarantees:

1. `finalized` is append-only; entry objects are never mutated.
2. At most one message is unfinalized, and it lives in `tail`.
3. Segment ids are stable: text appends per message id, tool calls key on
   `toolCallId`, diffs key on `toolCallId` plus path.
4. Every value is JSON-serializable: no functions, no class instances, no Date.
5. Unknown data is preserved: an unknown tag lands in `unknownUpdates` and an
   `unknown` segment renders an inert placeholder; it is never silently dropped.
6. Length is bounded (section 7.4 caps); truncation sets `truncated: true` or
   appends an explicit marker.
7. Non-`end_turn` stop reasons also produce a system row, so the user sees why
   the turn ended.
8. The usage status is ephemeral: `usage_update` replaces the single
   `usage:current` notice segment and `ViewState.usage` rather than
   accumulating lines, so repeated reports render once. `UsageStatus` is
   either turn token totals (`Usage`) or context occupancy (`ContextUsage`).

Sources of these caps: `src/state/segments.ts:16-18`,
`src/state/unknown.ts:11-12`, `src/state/reducer.ts:46`.

## 9. Security boundaries

### 9.1 Path jail (components 5, 6)

- Roots: the session `cwd` plus optional additional directories, each realpath
  resolved when the client starts (`src/acp/path-guard.ts:49-70`).
- Requested paths must be absolute and NUL-free; the candidate is resolved
  against a root, then realpath-checked. A symlink inside the root that resolves
  outside is rejected; a path is accepted only when the resolved target equals a
  root or starts with `root + "/"` (case-folded on Windows/macOS).
- Writes: an existing file is realpath-checked; a missing file is checked via
  its real parent plus basename, so a symlinked parent is caught and missing
  directories are never created.
- Failures are `-32602` (invalid params). The fs handler additionally rejects
  directories, non-regular files and reads over 1 MiB or writes over 5 MiB.
- Terminal `cwd` uses the same jail and must be an existing directory; command
  and args are spawned without a shell, so agent text cannot inject syntax.
- Hard links cannot be distinguished from regular files by path; they are not
  blocked (documented limitation).

### 9.2 Subprocess lifecycle (component 2)

- stdout carries protocol only; nothing writes to `child.stdin` outside the
  NDJSON stream, and nothing writes human text to stdout while Ink owns the
  terminal.
- Shutdown ladder: `stdin.end()`, wait 1000 ms, group SIGTERM, wait 1000 ms,
  group SIGKILL, wait 500 ms; then an orphan sweep and a bounded pipe drain
  (250 ms default; 150 ms in the app). Idempotent and memoized per child.
- posix: `detached: true` and `process.kill(-pid, sig)` kill the whole group;
  Windows: `taskkill /pid <pid> /T /F` via an arg array.
- Startup timeout (default 30 s from config; 15 s in `--check`) covers
  spawn-to-initialize; expiry is a typed failure that still runs the ladder.
- `SIGINT`/`SIGTERM`/`SIGHUP` and normal process exit route through the same
  shutdown (`installExitGuards`). Live children are force-killed by
  `killAllSync` on the final guard. Uncaught exceptions use Node's default
  handling; startup and runtime errors are caught in the CLI/app and still run
  the stop sequence.
- After exit, pipes are drained for a bounded window so descendants holding them
  open cannot hang the client.

### 9.3 Credential isolation (components 2, 10, 11)

- The client never opens `~/.vibe`, `~/.vibe/.env`, `~/.vibe/logs`, any keyring
  or any OS secret store. `resolveConfigPaths` throws if the config tree would
  resolve inside `<home>/.vibe` (`src/config/paths.ts:147-162`).
- Child env is an allowlist: HOME/PATH/SHELL/TERM/TMPDIR/USER/LOGNAME/LANG/LC_*/
  TZ/XDG_* on posix, the platform shims on Windows, plus explicit overrides
  (`src/process/env.ts:13-50`). Arbitrary parent variables are dropped, so
  secrets do not leak implicitly. Terminal children use the same allowlist and
  drop sensitive variable names.
- Auth failures are surfaced as an instruction to run the official Vibe CLI
  setup; the client never prompts for, stores or forwards a key.
- The logger redacts secret-shaped values before serialization
  (`src/logging/redact.ts`); no environment dump is written.
- Tests plant a decoy `~/.vibe/.env` under a temp HOME and assert it is never
  opened, and assert the config directory guard.

### 9.4 No network, no direct Mistral API

- No server: the program never calls `listen()` and never opens a port.
- No direct Mistral API: no `@mistralai/*` import, no `mistral.ai` API host, no
  API-key handling. Enforced by (a) the dependency allowlist and manifest checks
  in `scripts/audit-mandate.mjs`, (b) ESLint `no-restricted-imports` /
  `no-restricted-syntax` (Mistral SDKs, keyring modules, network modules, shell
  execution, `MISTRAL_API_KEY` reads), and (c) `npm run audit:mandate`, which
  scans `src/`, `tests/`, `scripts/` and `bin/` and exits non-zero on a hit.
- `--check` performs the initialize handshake only: no `session/new`, no
  `session/prompt`, no authentication. Tests prove zero prompts from the fake
  agent's request log.

### 9.5 Untrusted agent output

All agent-authored strings, paths, URIs and terminal output are untrusted.
Markdown is rendered from plain text (no HTML, no link auto-open); ANSI/control
sequences are neutralized before display (`src/tui/conversation/sanitize.ts`,
also applied to terminal output); no agent string reaches a shell.

### 9.6 Live activity surface (OpenCode plugin)

The activity path is display-only and adds no authority:

- **No thought content, globally.** `agent_thought_chunk` text is never read by
  `src/vibe/activity.ts` (only `reasoning_activity { active }` is emitted, and
  the RPC schema makes extra fields invalid), and the plugin's
  `progress.ts` status shows the fixed neutral `Reasoning`. No event, log line,
  RPC payload or disk write carries it.
- **Two sanitize layers.** Layer 1 in the core mapper, layer 2 at store append;
  `SecretRedactor` plus ANSI/OSC/CSI and control-character removal plus caps on
  every string, identifier fields (`sessionId`, `toolCallId`, `requestId`,
  `stopReason`, `signal`) included. Layer 2 rebuilds each event from its
  declared fields and applies the full pass to anything the core did not mark,
  so it never trusts an unmarked payload; for a marked event only the caps are
  left to do. The store never holds unsanitized payloads, the wire form is
  declared fields plus the store tags, and byte-identical output of both paths is
  pinned by tests (section 2.3).
- **Broadcast honesty.** `rpc.*` events reach every client on the same
  `opencode serve` instance; 2.4.1 has no per-session scoping and `?location=`
  is routing, not authorization. `invocationId`/`opencodeSessionID` are render
  filters; safety rests on content, not on delivery restriction.
- **No disk, bounded memory.** No `storage.store`, no fs writes, no
  transcripts; 200 events per invocation, 15 min closed retention, 50
  invocations, 32 MiB total, self-capped payloads.
- **TUI has no Vibe access.** `opencode-plugin/src/tui/**` imports no facade,
  no process module and no network module; it never spawns Vibe and close is a
  local panel release, never a cancel.
- **F2 unchanged.** Vibe's local builtin tools run under OS permissions; the
  ACP jail and the panel sandbox nothing and grant nothing, and approvals stay
  in the permission bridge.

Full statement: `SECURITY.md` (live-activity section) and
`docs/vibe-live-activity.md`.

## 10. Protocol notes (ACP v1 + vibe-acp)

- **Version.** Always send `protocolVersion: 1`. vibe-acp answers `1`. A non-1
  answer closes the connection with "agent requires ACP protocol vX"; v2 is
  never imported or requested.
- **Advertised client capabilities (actual):** `fs.readTextFile`,
  `fs.writeTextFile`, `terminal: true`. `elicitation.form` is absent because no
  form renderer exists; `plan` is not advertised (the reducer still renders plan
  updates if sent). `_meta` auth opt-ins (browser-auth-delegated,
  terminal-auth) are not sent.
- **Agent features gated from the ledger:** `session.load`, `session.list`,
  `session.resume`, `session.close`, `session.delete`,
  `session.additionalDirectories`, `prompt.image`, `prompt.audio`,
  `prompt.embeddedContext`. Only load/list/close are used by the session
  manager.
- **Registered reverse handlers:** `fs/read_text_file`, `fs/write_text_file`,
  all five `terminal/*` methods, `session/request_permission`,
  `elicitation/create` (answers `-32602`), plus notification handlers for
  `session/update`, `elicitation/complete` (ignored), and `"*"` for unknown
  extension notifications (logged, never throws). Unknown requests get
  `-32601`.
- **Closed update union.** The SDK v1 `SessionUpdate` is a closed union: an
  unknown tag is dropped by the SDK router before our handlers. The state store
  adds a total `default` branch that records the tag in `unknownUpdates` and
  leaves state intact for any future transport that delivers it.
- **Replay.** `session/load` requires `loadSession` and replays history as
  `session/update` before responding; the same reducer consumes it.
- **Permission ids.** Options come from the agent (`allow_once`, `allow_always`,
  path-scoped `allow_session_*` / `allow_permanent_*`, `reject_once`). They are
  rendered dynamically. `cancelled` and timeout mean deny.
- **Stop reasons.** `end_turn`, `cancelled`, `max_tokens`, `max_turn_requests`,
  `refusal`; only `end_turn` is silent. JSON-RPC errors (`-32000`
  unauthenticated, `-32800` cancelled, `-31001..-31008` harness errors) are
  typed, user-presentable failures.
- **Cancel.** `session/cancel` is a notification; the pending prompt resolves
  with `cancelled`; pending permissions are answered `cancelled`. The store
  closes the turn on cancel, so trailing `session/update` payloads are dropped
  until the next prompt calls `beginTurn()` (section 7.4).
- **Message size.** Multi-MB NDJSON lines are supported (`maxMessageBytes`
  pass-through); terminal output is truncated by `outputByteLimit` instead.
  JSON arrays/batches are never sent.
- **Non-TTY.** vibe-acp needs no TTY; logs go to files and stderr. The client
  never parses stderr as protocol and never treats non-JSON stdout as anything
  but a fatal protocol error.

## 11. Extension points and non-goals

Non-goals: own agent loop, tool implementations, model routing, prompt history
storage, session database, plugin API, multi-agent fan-out, network transports
(HTTP/WS), ACP v2, OAuth or credential handling, auto-approval.

Extension points that keep the layout: additional reverse-request handlers
registered through `AcpClient.registerRequestHandler`; new `Segment` kinds (the
TUI renders unknown kinds as inert placeholders); `_`-prefixed extension
notifications surfaced through `onUnknownNotification`; a future packaging
channel (for example `bun build --compile`) that leaves `src/` untouched.

## 12. Resolved questions

| Question | Resolution | Source |
|---|---|---|
| Does vibe-acp need a TTY? | No; ACP on piped stdout, logs to files | T01 section 3 |
| Which protocol version? | 1, always | T01 section 6; `src/acp/client.ts` |
| Which TUI library on Node 20? | Ink 6; OpenTUI is runtime-blocked | T04 section 8 |
| Which SDK API? | `client()` + `ndJsonStream` | T02 section 2 |
| Where do sessions live? | Vibe's own store; load/list, no local DB | T01 section 11 |
| Why not OpenCode internals? | Its TUI needs the OpenCode binary; independent app mandated | T03 section 4.2 |
| Is vibe-acp installed here? | Yes, 3.1.2; `--check` passed on 2026-11-23 | `docs/research/vibe-check-output.md` |
