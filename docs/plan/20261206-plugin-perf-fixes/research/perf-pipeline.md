# Perf research 1/2: activity pipeline + execution path (agent: perf-pipeline, plan 20261206-plugin-perf-review)

Hot path: every ACP session/update is dispatched SYNCHRONOUSLY in the NDJSON read loop
(src/acp/client.ts:438-452) -> facade onUpdate (src/vibe/index.ts:~393-406) -> per-event
consumers: runLog+progress (execute.ts onEvent ~208-212), layer-1 sanitize+map
(src/vibe/activity.ts:424 mapSessionUpdate), then plugin onActivity -> store.append
(session.ts:80-86 -> store.ts:206) -> layer-2 sanitize (store.ts:210) -> measure
JSON.stringify (store.ts:228) -> publisher (publisher.ts:74) -> RPC emit (index.ts:~140-149)
-> host broadcast to EVERY connected client. Plugin per-event CPU is on the ACP read path
(backpressure on the agent stream); per-emitted-event host cost scales with RPC clients.

## Ranked findings

1) DOUBLE FULL SANITIZE of every event (layer1 src/vibe/activity.ts:443 sanitizeActivityText
   ~216-228: 3 regex replaces; layer2 opencode-plugin/src/activity/sanitize.ts:100-110 same
   3 replaces via store.ts:210-213; redaction src/logging/redact.ts:69-79 redactString =
   4 DEFAULT_REDACTION_PATTERNS (27-32) + split(secret).join() per env secret (75-77),
   K=10-50 typical). Coalescing (75ms, publisher.ts) only reduces emit rate; sanitize runs
   BEFORE it at full raw rate. Cost: ~2*(11+K)*len char-ops per string field. Fix: sanitize
   once (layer2 structural-only or trusted flag from layer1), combine 4 patterns into one
   alternation, short-circuit when envSecrets empty, cache redactString for repeated short
   strings.

2) PER-EVENT JSON.stringify in store just for byte accounting, twice in steady state:
   store.ts:228 measure(wire); measure at 413-415 = Buffer.byteLength(JSON.stringify(event));
   trimRing 307-313 shift + subtractBytes 365-372 re-runs measure per eviction. Fix: O(fields)
   length estimate, exact bytes lazily only when within ~10% of budget.

3) DIFF-HEAVY tool_call_update path: buildDiff countChangedLines (activity.ts:857-879 ->
   src/state/segments.ts:128-150 Myers diffLines over FULL old+new), result.ts:113-127
   recordContent + countLineDelta 507-524 (line Maps over both texts) for every tool_call AND
   tool_call_update (146-155), then layer-2 sanitizeDiff (~279-296), then store measure.
   ACP edit tools re-send cumulative diffs per update. Fix: skip when newText unchanged
   (length+hash), cap diff text BEFORE counting, count only on tool_completed, or use the
   cheap multiset comparison.

4) RPC BROADCAST FAN-OUT: index.ts:~140-149 events.emit("activity", event); rpc.ts
   EVENT_VARIANTS ~183-430 (25 objects, additionalProperties:false) in oneOf (~433); events
   go to EVERY client on the serve instance (AGENTS.md, docs/vibe-live-activity.md). Host
   validates per emit per client. Text coalesced ~13/s but tool/permission/lifecycle/error
   events immediate (publisher.ts:74-98). Fix: reorder EVENT_VARIANTS hottest-first
   (assistant_chunk, tool_updated, usage_updated); coalesce consecutive tool_updated per
   toolCallId. Host-side per-client cost out of plugin control.

5) PUBLISHER bufferText quadratic concat + uncapped merged delta: publisher.ts:126-138,
   :132 last.text += delta, :133 {...event, delta: last.text} per chunk; merged delta never
   re-capped at LAYER2_CAPS.text=4000 (sanitize.ts:50) / rpc.ts MAX_TEXT=4000 (:39) - an
   oversized merged assistant_chunk could be REJECTED by host validation and dropped
   (correctness symptom). Fix: array accumulate + join at flush; truncateSurrogateSafe at
   flush.

6) TUI panel full re-render per event (client side): tui/client.ts applyLive ~195-213
   notify per wire event; panel.tsx:64-66 setState; view memo panel.tsx:92-110 rebuilds
   entire view; view.ts:105-108 tail() splitLines FULL assistant buffer (<=20KB,
   model.ts MAX_ASSISTANT_CHARS); view.ts:112-124 diffLines splits full diff newText/oldText
   (<=20KB each) for every non-completed tool per render; view.ts:240 slices MAX_LINES=400
   then .map(plain), plain() 40-52 per-char codePointAt loop; state() re-sorts all models
   per notify (client.ts ~360). Fix: cache splits keyed by (length, tail-hash) or last N
   lines via lastIndexOf; skip plain(); coalesce notify ~16ms microtask/rAF batch.

7) HYDRATE/REPLAY scales with retained history: tui/client.ts hydrate ~290-320 loops up to
   50 summaries with sequential await hydrateOne; each getSnapshot (<=200 events) + sort +
   per-event parse (tui/types.ts:180-260) + applyEvent; up to 50x200=10k events per panel
   open. Fix: eager hydrate only selected/latest, lazy others; cap replay to last N;
   bounded concurrency.

8) Store bookkeeping (minor, bounded): evictByCount/evictByBytes per append store.ts:241-242;
   eventsAfter filter 275-279; latestState sort 290-294; snapshot copies ring 266-273.
   Bounded by 50 invocations / 200 events.

9) runLog+progress per-event work (minor-moderate): result.ts:132-160 onEvent appendCapped
   concat per chunk (:139), recordToolCall reallocates object + mergeLocations copies
   (:92-110, 500-506); progress.ts:114-160 emitProgress offer() computes oneLine (2 regex +
   truncate ~198-206) on FULL chunk text BEFORE throttle/dedup drop (~95-111). Fix: dedup
   check before oneLine; reuse tool-call objects in place.

10) SEMAPHORE convoying by design: semaphore.ts:36-52, DEFAULT_LIMIT=1; slot held for whole
    turn incl. permission waits (permission-bridge.ts 300s timeout). cwd resolution
    (execute.ts:141, cwd.ts:44-66) is BEFORE acquire (:143) - correct, keep it there.
    Fix: none; document options.concurrency if latency matters.

## Positive / confirmed not-issues
- No fs writes on activity hot path (store/publisher/session/sanitize import no fs; only
  cwd.ts once per invocation).
- Timer churn bounded: one publisher timer, one trailing progress timer, one 60s unref'd
  sweeper (store.ts:374-381), all unref'd (timers.ts:22-26).
- Store bounded: 200-event ring, 50 invocations, 32 MiB, 15 min retention (store.ts:31-36).
- Emit rejections caught (publisher.ts:178-189).

## Speculation / unverified
- Host-side per-client schema validation cost; rejection of oversized merged assistant_chunk
  deltas; assume 100-300 ACP updates/turn, chunk deltas 0.2-4KB, diffs up to 40KB, K=10-50,
  1-3 RPC clients. No live run exists (AGENTS.md known gaps).

## Top optimization order
1) single sanitize + combined regex + env-secret short-circuit; 2) length-based measure;
3) skip/cache diff line counting, pre-cap diff text; 4) coalesce tool_updated + reorder
oneOf; 5) publisher join-at-flush + cap merged delta 4000; 6) panel tail-scan, skip plain,
batch notify ~16ms; 7) lazy hydrate.
