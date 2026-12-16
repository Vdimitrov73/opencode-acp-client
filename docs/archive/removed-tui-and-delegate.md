# Removed components: Ink TUI and delegate/Live Activity plugin

Historical material moved from `docs/architecture.md` on 2026-12-15. The Ink
TUI (`src/tui/`, `src/cli/app-root.tsx`, `src/app.ts`), the `opencode-plugin/`
delegate package (`delegate_to_mistral_vibe` tool plus Vibe Live Activity panel)
and their activity pipeline were removed from the shipped tree on 2026-12-12.
Nothing below describes current code; it is retained for provenance and design
history. Current architecture: [../architecture.md](../architecture.md).

## 1. Removed Vibe live activity and activity pipeline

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
CLI-free direction for `src/vibe/**`. Operator documentation:
(operator documentation for the panel was removed with it, 2026-12-12);
security: section 9.6 and `SECURITY.md`.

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

## 2. Removed interactive startup

### 4.1 Startup (interactive) - REMOVED 2026-12-12

The composition root described here (`src/app.ts` + renderer selection) was
removed with the TUI; the facade path in 4.2/4.3 supersedes it.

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

## 3. Removed TUI boundary

### 7.10 TUI boundary (component 9) - REMOVED 2026-12-12

Historical: the Ink root, plain fallback renderer, and input handling
described here were deleted with `src/tui/`; the view model (section 8)
remains for facade consumers.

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

## 4. Removed live activity security surface

### 9.6 Live activity surface (OpenCode plugin) - REMOVED 2026-12-12

Historical record: the delegate plugin and its Live Activity panel were
removed on 2026-12-12 (R19); nothing below describes shipped code. The
activity path was display-only and added no authority:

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

Full statement: `SECURITY.md` (provider plugin section; the
live-activity section was removed with the panel, 2026-12-12).
