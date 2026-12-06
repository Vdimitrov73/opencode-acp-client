# Perf research 2/2: vibe-activity TUI panel (agent: perf-tui, plan 20261206-plugin-perf-review)

Scope: opencode-plugin/src/tui/{client,context,index,model,panel,scroll,view,types}, rpc.ts,
activity/{sanitize,store,publisher,session}, index.ts, src/vibe/activity.ts layer-1 mapper,
listed tests, docs/vibe-live-activity.md.

## Evident hot paths

1) Every RPC event triggers a synchronous, full-panel re-render - no batching, no dirty check.
   client.ts:192-206 applyLive ends in notify() (:101-109) on EVERY event; onWireEvent
   (:319-329) feeds every broadcast frame; panel.tsx:69-71 setState(props.client.state());
   client.ts:352-363 state() builds a new object + sortedModels() (:121-123) re-sorts up to
   50 models per call so the Solid signal always fires; panel.tsx:92-110 view memo reruns
   buildPanelView per event; effect panel.tsx:111-118 calls scroll.setViewport/setTotal/sync
   -> el.scrollTo (panel.tsx:88) per event. Cost: O(400*width + 2*20k splits) per event.
   Fix: coalesce notify to microtask/rAF (one render per frame); dirty flag to skip notify
   when event is not for the selected invocation; scrollTo only when position() changed.

2) Whole feed rebuilt + re-sanitized into fresh strings each render, so <For> invalidates
   every row. view.ts:150-237 buildPanelView rebuilds entire lines array; :236
   lines.slice(-MAX_LINES).map(plain); plain() view.ts:39-51 = escape regex + per-char
   codePointAt loop + trailing-space regex, always new string (MAX_LINES=400, view.ts:22);
   panel.tsx:130 <For> treats all rows as changed. Fix: plain() returns input ref when a
   single test regex finds nothing to strip; memoize buildPanelView by (model version, width,
   compact, elapsed-second); or index-keyed rendering.

3) O(20k)-per-event string work for assistant text in model and view. model.ts:267
   model.assistant = clip(`${model.assistant}${event.delta}`, MAX_ASSISTANT_CHARS=20_000 :20,
   clip :80) - full concat+slice per assistant_chunk; view.ts:195 tail(selected.assistant,40)
   -> splitLines :84-86 splits ENTIRE up-to-20k string per render; view.ts:140 tail(finalText,3)
   splits again. Publisher 75ms coalescing bounds live to ~13 chunks/s (~0.5M char-copies/s);
   hydration replays up to 200 chunks x 20k. Fix: chunk ring + materialize only rendered tail;
   or slice to last ~4k chars before splitLines.

4) No session/visibility filtering before model update + notify. Bus broadcasts rpc.* to
   EVERY client (rpc-serve-activity.test.ts 'broadcasts to every connected client';
   docs 'Broadcast honesty'). client.ts:319-329 onWireEvent applies every event regardless of
   session; applyLive notifies unconditionally; currentSessionID() :112-118 host
   ui.router.current() per event (:198, :176-190). With N<=50 invocations server-wide each
   event costs parse+apply+notify+full re-render+host router call. Fix: skip notify when
   event not for selected invocation and selection/auto-open unchanged; cache session id,
   invalidate on route change.

5) Startup hydration serial per invocation, replaying up to 200 events each with full parse
   + sort + apply. client.ts:283-296 loop await hydrateOne :287-288 (up to 50 sequential
   getSnapshot/getEventsAfter round trips); hydrateOne :241-272 copies+sorts :249, applies
   each :253,268; parse field-by-field types.ts:192-320, parseEvents:325, parseSnapshot:336.
   Worst case ~50x200x(parse+20k concat). Fix: bounded concurrency (~4-8), incremental notify
   per invocation, skip full replay for closed non-selected invocations.

6) Server-side per-event cost inside OpenCode process: store.ts:206-243 append runs layer-2
   sanitizeActivityEvent :210 (ANSI/CRLF/control regexes + SecretRedactor.redact per string
   field, sanitize.ts:100-111, patterns :58-60) on top of layer 1, then measure(wire) =
   Buffer.byteLength(JSON.stringify(event)) :229,:416-418 just for byte accounting; session.ts
   :85-88 publishes; index.ts:125 emits to all clients; publisher coalescing copies
   accumulated text per chunk (:132-133). Fix: cheap measure estimate; fast-path layer 2 for
   layer-1-sanitized fields.

7) Per-event host crossings + unconditional per-render host layout: panel.tsx:111-118 reads
   renderer.height :113 and calls setViewport/setTotal/sync -> el.scrollTo per view change
   even when offset unchanged (scroll.ts:23-31 recomputes maxOffset); client.ts:112-118 host
   router.current() per event. Fix: cache renderer height in resize-driven signal; scrollTo
   only when position changed; cache session id per route change.

## Negative evidence (clean)
- Subscription lifecycle: exactly one events.on('activity') (client.ts:341), removed in
  dispose (:373-390, asserted unsubscribed()===1 in client.test.ts); panel subscribes once
  with onCleanup (panel.tsx:69-71); store sweeper unref'd + cleared. No leaks.
- Per-keystroke: scroll keys call only handle.scroll.* + sync (index.ts:116-145); no model
  update per keypress.
- Bounds/trimming: model caps small, spliced (tools<=50, plan<=100, errors<=20, files<=20,
  model.ts:21-26); client evicts closed invocations past 50 (client.ts:146-154); store ring
  200 / evict by count+bytes (store.ts:231-243,318-338) - all O(bound) per event.

## Speculation (host behavior not observable in-repo)
- Whether the 2.4.1 host re-invokes the slot render callback per frame (index.ts:85 ->
  panel.tsx:56 creates a new <Panel> per call, each with own subscription :69) and whether
  the slot stays mounted while the panel is closed (client mutates/notifies regardless of
  visibility).
- Host-side relayout cost of one scrollTo per event.

## Scaling summary
- Full view rebuild + <For> + scrollTo: client.ts:192-206, panel.tsx:69-118,130, view.ts:150-237 -> events/s x lines(<=400) x width
- plain() per-char sanitize: view.ts:39-51,236 -> rendered chars per event
- 20k concat + 2 full splits: model.ts:267, view.ts:140,195 -> events/s x assistant len; replay x ring(200)
- Unconditional apply+notify for all sessions: client.ts:319-329,192-206 -> server-wide invocations(<=50) x event rate; host cost x RPC clients
- Serial hydration: client.ts:283-296 -> sessions x ring x per-event cost
- Double sanitize + stringify + broadcast: store.ts:210,229,416-418, index.ts:125 -> raw ACP event count (pre-coalesce)
