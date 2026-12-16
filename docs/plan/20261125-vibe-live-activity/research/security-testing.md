# Security model and test strategy for live activity (w1-security-tests)

Plan 20261125-vibe-live-activity, task w1-security-tests. Read-only research at
HEAD dfd9316; this file is the only artifact. ASCII only. Sources: plan.yaml +
architecture.md of this plan (rev 1), research/acp-mapping.md (same dir, the
locked event model), docs/plan/20261124-opencode-vibe-plugin/research/
security-permissions.md and testing.md (F2, F1-F16, loading sequence, mock
shape), src/vibe/index.ts, src/acp/client.ts, src/state/{store,reducer}.ts,
src/logging/{index,redact}.ts, src/tui/conversation/sanitize.ts,
opencode-plugin/src/{index,execute,progress,permission-bridge,result}.ts,
opencode-plugin/{package.json,vitest.config.ts},
opencode-plugin/tests/{integration/loading.test.ts,
integration/helpers/execute-harness.ts}, tests/fake-agent/{fake-agent.mjs,
README.md}, tests/unit/vibe-imports.test.ts, scripts/audit-mandate.mjs,
eslint.config.mjs:109, SECURITY.md, root vitest.config.ts.

DoD items covered by this file: (3), (13)-(19). DoD(16) is adjudicated GLOBAL:
thought text is discarded in the activity pipeline AND progress.ts gets a
neutral "Reasoning" indicator (global_findings, orchestrator-adjudication,
confidence 0.95).

## 1. Security model for the RPC/TUI activity surface

### 1.1 Trust boundaries and data flow (citations)

```
vibe-acp subprocess (UNTRUSTED agent output)
  -> ACP session/update notification, dispatched at src/acp/client.ts:439-452
     into SessionUpdateEvent { sessionId, update, raw } (client.ts:75-79)
  -> facade onUpdate wiring (src/vibe/index.ts:334-342, try/catch + logger)
  -> NEW core mapper src/vibe/activity.ts -> onActivity(ActivityEvent)   [layer 1 sanitize]
  -> plugin execute.ts wiring (invocationId + opencodeSessionID tagging)
  -> opencode-plugin/src/activity/sanitize.ts                            [layer 2 sanitize]
  -> activity/store.ts append (seq assigned BEFORE emit, ring, closed flag)
  -> activity/publisher.ts (coalesce/throttle, FIFO, final flush)
  -> registration.events.emit("activity", event)  (ctx.rpc.register in setup)
  -> OpenCode event bus, type "rpc.opencode-acp-client.vibe-activity.activity"
  -> TUI plugin: context.client.rpc(DEF).events.on + getSnapshot/getEventsAfter
  -> TUI local model (dedupe by (invocationId, seq)) -> Solid panel in session.panel
```

The store lives server-side in the long-running plugin process; nothing is
written to disk; RPC is the only transport (no network listener is added by
this feature - the existing `opencode serve` instance carries it).

### 1.2 Sanitization pipeline (defense in depth, two layers)

Layer 1 (core, src/vibe/activity.ts, before onActivity): every string payload
passes SecretRedactor (src/logging/redact.ts:35-81: DEFAULT_REDACTION_PATTERNS
:22-27 - Bearer tokens, Authorization headers, key=value secrets, sk- keys,
32+ hex blobs - plus literal values of sensitive-looking env vars collected in
memory only, redact.ts:83-96, never written) + ANSI/OSC/CSI strip +
control-char removal (same patterns as src/tui/conversation/sanitize.ts:13-19
and opencode-plugin/src/result.ts:432-434) + per-field caps + surrogate-safe
truncation (result.ts:445-453 pattern). Layer 2 (plugin,
src/activity/sanitize.ts at store append): the same pipeline re-applied to every
event before it enters the ring and before events.emit - so even a future core
regression cannot leak unsanitized content onto the wire, and the store never
holds unsanitized payloads in memory.

Per-payload caps (locked, architecture.md section 6): text delta/assistant
text/message 4_000 chars; diff oldText+newText combined <= 20_000; title 200;
message 1_000; plan max 100 entries x 500 chars. All caps are character caps
with an explicit truncation marker, never mid-surrogate.

SecretRedactor is re-exported additively through the facade
(`export { SecretRedactor, DEFAULT_REDACTION_PATTERNS, REDACTED }` from
src/vibe/index.ts; src/logging/index.ts:3-7 already exports them) so the plugin
sanitizes without importing internals (plan.yaml decision, w3 delta).

### 1.3 Thought-content exclusion (DoD 16, GLOBAL)

- The core view model DOES keep thought text for consumer A
  (src/state/reducer.ts:992-993 -> applyChunk kind "thought", :441-447
  appendReasoningSegment). The activity pipeline is separate and must never
  read it: in the mapper's switch, the `agent_thought_chunk` case emits
  `reasoning_activity { active: true }` and never touches `update.content`
  (acp-mapping.md section 4). The text is discarded at this single point,
  before sanitize/caps.
- progress.ts:117-120 currently shares the thought case with
  agent_message_chunk and forwards capped text as `Vibe: <text>`; it is
  replaced with a separate case offering the neutral status "Reasoning"
  (`chunkText` never called for thoughts). DoD(16) is GLOBAL, so this
  replacement is in scope for the activity work, not optional.
- Schema-enforceable: the RPC event schema gives `reasoning_activity` exactly
  `{ active: boolean }` and `additionalProperties: false` on the variant, so a
  payload carrying text fails validation (acp-mapping.md section 8).
- No bypass option exists; no LLM-generated reasoning summary is produced.
- Proof tests: unit mapper test drives all 19 SDK variants and asserts no
  thought string appears in any emitted event; fake-agent `stream`
  (fake-agent.mjs:278-282) and the new `activity` scenario carry a unique
  marker string in the thought chunk and the e2e asserts the marker appears in
  NO RPC event, NO store snapshot and NO log line; grep assertion (section 4)
  keeps thought field names out of every module except the mapper.

### 1.4 No credentials, env vars or transcripts reach events or disk

- The plugin never reads credential stores: no `~/.vibe`, `.env`, keyrings
  (SECURITY.md:110-129; audit-mandate.mjs forbidden patterns); the child env is
  the buildChildEnv allowlist plus explicit overrides (src/process/env.ts,
  cited in security-permissions.md section 6), terminal children additionally
  drop KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH names (src/acp/terminal.ts:39,
  :289). MISTRAL_API_KEY is never read.
- Redaction covers agent output that happens to contain a token in passing
  (redact.ts header comment :1-15): every RPC payload string is redacted
  (section 1.2), so even a Vibe echo of a secret is scrubbed before emit.
- Nothing activity-related to disk: no `storage.store` in the TUI entry, no fs
  writes in src/activity/**, no transcripts; logs go through src/logging which
  redacts every record before serialization (SECURITY.md:126-129). The fake
  agent's own logs (FAKE_AGENT_LOG/FAKE_AGENT_EVENTS) are test-only files under
  /tmp/opencode and log method names/paths/counts, never content
  (fake-agent README "Environment variables").
- Proof sketch: grep assertions (section 4) + unit tests asserting every event
  field is the output of sanitize(); e2e canary secrets (a fake `sk-...` key
  and a `token=...` string planted in tool title / notice description /
  assistant text by the `activity` scenario) must appear as `[redacted]` or be
  absent in every emitted event.

### 1.5 Broadcast honesty (critic requirement - no overclaim)

RPC events emitted server-side are BROADCAST to all clients connected to the
same `opencode serve` instance as `rpc.<id>.<event>` (plan.yaml assumption
"opencode-241-tui-rpc" and rev1-critic-review global finding, confidence 0.9).
The invocationId + opencodeSessionID tags are RENDERING FILTERS, NOT ACCESS
CONTROL: they let the TUI pick what to display, but they do NOT prevent
delivery to any other subscribed client on the instance. The security model
therefore rests on CONTENT, not on delivery restriction: events contain no
thought text, no credentials (redaction), capped payloads only - so broadcast is
safe by construction, and the docs must state plainly that any client on the
serve instance can read sanitized activity. OPEN REQUIREMENT recorded for
w1-rpc: task w1-rpc item (e) must answer whether 2.4.1 has any location/session
scoping for rpc events, and item (f) any rpc payload size limits; until w1-rpc
answers, this file claims no scoping and no payload limit exists. The TUI
panel must likewise never claim that tags hide events from other clients.

### 1.6 TUI-side guarantees

- src/tui/** (root) and opencode-plugin/src/tui/** never import
  `opencode-acp-client` (the Vibe facade), never import `node:child_process` /
  spawn / exec*, never call listen(): the TUI NEVER spawns Vibe and never
  touches ACP; grep-enforced (section 4). Current negative evidence: grep for
  child_process|spawn|opencode-acp-client over src/tui/ matches only the
  APP_NAME string constant at src/tui/types.ts:20 - no import. The root
  import-graph test tests/unit/vibe-imports.test.ts (BFS from
  src/vibe/index.ts with a negative control on src/app.ts, :145-181) is the
  sole tui/cli exclusion enforcement for src/vibe and must stay green with the
  new activity module.
- The TUI entry imports only `@opencode/plugin/tui` (host-rewritten), the
  shared src/rpc.ts JSON-Schema literal (no runtime SDK import), the host
  solid JSX runtime, and local files (architecture.md section 2.1/3).
- Close-without-cancel: panel close calls only `input.close()`
  (PanelInput.close, architecture.md section 2.1) - no RPC, no AbortSignal, no
  cancel path; a test asserts no cancel-path code runs on close
  (architecture.md section 10.3).
- Permissions are informational only: approval stays in the existing bridge
  (opencode-plugin/src/permission-bridge.ts: save: [] on every assert
  (:139), allow_once cap, unknown kind denies without asserting (:114-116);
  facade reverse mapping pickAutoAllowOption, src/vibe/index.ts:269-274). The
  panel only displays permission_requested/approved/rejected/timed_out events.
- Cross-session tagging: every event carries invocationId (crypto.randomUUID
  per facade instance, minted at createVibeAgent entry) + opencodeSessionID
  (= context.sessionID from the tool context); the TUI keeps per-invocation
  models, no global singleton merging (architecture.md section 11).
- Broken-TUI-entry isolation: server and TUI are separate entrypoints
  (exports "." + top-level "tui" field), so a TUI load failure cannot break the
  server plugin or the tool (architecture.md section 10.1); a loading test
  proves it per the w1-tui-api recipe (broken tui entry in a throwaway copy;
  tool id and RPC still served).
- Root `eslint .` lints opencode-plugin/** (eslint.config.mjs:109 ignores only
  dist/node_modules/coverage), so mandate rules (no net/http, no exec*, no
  keyrings, no MISTRAL_API_KEY) apply to plugin src/tui as well;
  audit:mandate SCAN_DIRS = src/tests/scripts/bin (scripts/audit-mandate.mjs:27)
  does not scan opencode-plugin/, so the plugin enforces the same rules by its
  own suite + grep tests (security-permissions.md section 7).

### 1.7 Memory / DoS bounds

- Per-invocation ring: max 200 events; monotonic seq assigned at append BEFORE
  emit (race-safe subscribe+snapshot, architecture.md section 7.4).
- Retention: completed/cancelled/failed invocations kept 15 min, swept by an
  unref'd interval; active invocations never expire (timers unref'd per
  opencode-plugin/src/timers.ts nodeTimers).
- Invocation-count bound: max 50 tracked invocations, evict oldest completed
  first; active invocations are never evicted by count.
- Total memory bound: the store accounts bytesApprox per invocation
  (sum of capped payload sizes) and evicts oldest-completed-first when the total
  exceeds a byte budget. LOCKED PROPOSAL for W2 (architecture.md names the bound
  but no number): DEFAULT_MAX_TOTAL_BYTES = 32 MiB; with the caps of section
  1.2 the worst case per event is ~75 KB, so 50 x 200 x 75 KB is a theoretical
  ceiling the byte budget must cut down; the ring cap (200), the invocation cap
  (50) and the byte budget are all enforced, byte eviction oldest-completed
  first, never evicting the active invocation's tail below what the terminal
  event needs.
- Publisher emit-rate throttle: assistant text coalesced over a 50-100 ms
  window (unref'd trailing flush), consecutive identical reasoning_activity
  collapsed, usage throttled last-wins, lifecycle/tool/permission/error events
  ALWAYS immediate, strict FIFO (coalescing merges only adjacent text chunks),
  final text flushed before any terminal event (architecture.md section 8).
- RPC payload size limits: UNKNOWN until w1-rpc item (f) answers; recorded as
  an open requirement. The plugin-side caps (section 1.2) bound what we emit
  regardless.

### 1.8 F2 restated (never weakened)

Vibe 3.1.2 local-mode builtin tools (file_system.*, bash, ...) run inside the
Vibe process under the OS permissions of the user; the ACP path jail
(src/acp/path-guard.ts, src/acp/terminal.ts) constrains only ACP reverse
requests and does NOT sandbox them (SECURITY.md:76-108, live evidence
docs/review/live-phase2.json / live-phase4.json). The activity panel is
display-only and grants nothing; it must never claim that the ACP jail or the
panel sandboxes Vibe. The control point remains the permission bridge
(permission-bridge.ts) surfacing every session/request_permission to the
OpenCode user with save: [] and at most allow_once on the wire
(security-permissions.md sections 2-3, 5).

## 2. Test matrix: DoD (3), (13)-(19) -> concrete files and scenarios

All tests are non-billable (fake-agent only; never `opencode run --prompt`;
the single live smoke test is manual, warned, documented - DoD 20), env
isolated (OPENCODE_CONFIG_DIR / OPENCODE_DB file path / XDG_* into /tmp/opencode
throwaways), temp dirs, 30 s vitest timeouts (root vitest.config.ts:7;
plugin vitest.config.ts:18 with fileParallelism:false and a raised bounded
per-test timeout only in the boot/loading file), no orphans (client-runner
SIGKILL pattern + isAlive pid probe,
opencode-plugin/tests/integration/helpers/execute-harness.ts:42-50).

| DoD | Test layer | Concrete file / scenario | Assertions |
|---|---|---|---|
| (3) core emits normalized events | root unit | tests/unit/vibe-activity-mapping.test.ts (new) | totality: every SDK v1 variant (types.gen.d.ts:2455-2493) and every facade lifecycle point maps to an event or IGNORED, matching research/acp-mapping.md sections 2-3; reducer citations reducer.ts:987-1054, diff :541-557 |
| (3) thought exclusion | root unit | tests/unit/vibe-activity-thought.test.ts (new) | agent_thought_chunk with marker text -> only reasoning_activity {active:true}; marker string absent from every emitted event field (deep scan of JSON.stringify(event)) |
| (3) sanitize | root unit | tests/unit/vibe-activity-sanitize.test.ts (new) | canary secrets (Bearer x, sk-<8+>, token=..., 32-hex, env value via injected env record) -> [redacted]; ANSI/OSC + control chars stripped; caps enforced (4000/20000/200/1000/100x500); surrogate-safe truncation |
| (3) lifecycle + sequence | root unit + integration | tests/unit/vibe-activity-lifecycle.test.ts; tests/integration/vibe-activity.test.ts driving createVibeAgent with onActivity over fake-agent `stream` / `cancel`+late-updates / `permission` / `conn-loss` | invocation_started, process_started, acp_initialized, session_created, prompt_submitted, completed/cancelled/failed, process_exited in order; post-terminal drop (emitter's own terminal flag, acp-mapping.md section 5; d18b70b gate store.ts:88,127,140,190,193 untouched); FAKE_AGENT_LOG/FAKE_AGENT_EVENTS cross-check |
| (3) import graph | root unit | tests/unit/vibe-imports.test.ts (existing, must stay green) | src/vibe/activity.ts imports no tui/cli; walker non-vacuous via control |
| (13) store bounds | plugin unit | opencode-plugin/tests/unit/store.test.ts (new) | ring 200 with eviction; 15 min completed retention with injected clock + unref'd sweeper; closed flag drops post-terminal appends; max-50 invocation eviction oldest-completed-first; byte budget eviction; zero disk (grep) |
| (13) race-safe replay | plugin unit (mocked Context) + RPC integration | tests/unit/tui/client.test.ts; tests/integration/rpc-serve-activity.test.ts over `opencode serve --port 0 --hostname 127.0.0.1` (pattern of loading.test.ts:14) | subscribe-then-snapshot loses nothing; dedupe by (invocationId, seq); getEventsAfter resumes; expired history -> snapshot returns retained window + latest state; seq monotonic assigned before emit |
| (13) publisher | plugin unit | tests/unit/publisher.test.ts (new) | 50-100 ms text coalescing with manual timers (tests/helpers/manual-timers.ts); lifecycle/tool/permission immediate; strict FIFO; final text flushed before terminal; usage throttled last-wins; emit-error tolerance (emit rejection never breaks execute) |
| (13)/(17) sanitize at layer 2 | plugin unit | tests/unit/sanitize.test.ts (new) | store.append re-sanitizes: double-emit of a pre-dirty event still redacted/capped; store never holds unsanitized payload |
| (14) isolation | plugin unit + integration + RPC multi-session | tests/unit/session-wiring.test.ts; tests/integration/concurrency.test.ts pattern (T1-T4 of testing.md section 6); rpc-serve test with two clients | unique invocationId per call (two concurrent invocations -> distinct ids, semaphore respected, separate store records, TUI selector models separate); every event tagged invocationId + opencodeSessionID; broadcast note: both clients RECEIVE all events, tags only filter rendering (assert delivery, not denial - section 1.5) |
| (15) cancel representation | plugin unit + e2e | tests/unit/execute-activity.test.ts (mocked ctx.rpc); e2e `activity` cancel variant | abort -> cancelling emitted before terminal cancelled; terminal event closes record; late notifications cannot reopen (late-updates modifier); no stale running; d18b70b gate preserved |
| (16) thought exclusion end-to-end | plugin unit + e2e + grep | tests/unit/progress.test.ts (updated: neutral "Reasoning", never `Vibe: <thought>`); opencode-plugin/tests/integration/e2e-activity.test.ts; grep test tests/unit/tui/grep.test.ts (new) | no thought marker in any RPC payload/store snapshot/log; progress.ts thought case sends only the neutral status; no thought-content field name outside src/vibe/activity.ts |
| (17) redaction on the wire | plugin unit + RPC integration + e2e | sanitize.test.ts; rpc-serve-activity.test.ts; e2e-activity.test.ts with canary secrets in tool title/notice/assistant text | every string field passes SecretRedactor + ANSI strip + caps at BOTH layers; [redacted] present, canary absent from emitted events |
| (18) throttling/ordering | plugin unit + e2e | publisher.test.ts; e2e-activity.test.ts | coalescing window honored; immediate transitions; order never reordered; final text never lost (present in final snapshot even after coalescing); emit-rate bounded under a chunk burst |
| (19) RPC contract round trip | RPC integration over serve | opencode-plugin/tests/integration/rpc-serve-activity.test.ts (new, /tmp/opencode, env isolation, Node driver using the plugin's @opencode/client) | register (ctx.rpc.register with shared def id "opencode-acp-client.vibe-activity"), publish via events.emit, subscribe via client.rpc(DEF).events.on AND data.on("rpc.<id>.activity"), snapshot/getEventsAfter/listInvocations/getLatestState/handshake, race dedupe, disconnected client mid-emit (server must not throw), registration.dispose()/unload, multi-session broadcast (documented honestly), broken-tui-entry isolation per w1-tui-api(h) |
| (19) loading | loading integration | opencode-plugin/tests/integration/loading-activity.test.ts (extends loading.test.ts pattern: serve --port 0, probe ctx.tool.list(), md5 of /home/user/.config/opencode/opencode.json before==after, loading.test.ts:99-101,180,282,332) | dual server+TUI load per w1-tui-api recipe; exact tool id delegate_to_mistral_vibe and no namespaced variant; /vibe-activity slash + panel claim assertions per w1-tui-api; config md5 unchanged; server plugin + tool work when the TUI entry is broken |
| (19) e2e full sequence | e2e fake-agent | tests/fake-agent scenario `activity` (wire spec section 3) + opencode-plugin/tests/integration/e2e-activity.test.ts driving the real execute path | emitted RPC sequence equals the expected normalized sequence; thought marker absent everywhere; plan updated in place; tool diff capped and present; usage deduped; permission informational; cancel variant -> cancelling -> cancelled, late updates dropped; mid-invocation TUI-side reload recovery (kill subscriber, re-subscribe -> snapshot+replay exact, dedupe, expired-history fallback); two concurrent invocations isolated |
| (19) gates | all | npm run build/typecheck/lint/unit/integration/audit:mandate at root; plugin build/typecheck/test; docs/opencode-plugin-verify.sh | counts >= 254 unit / 43 integration plus new; plugin 94 plus new; no billable inference anywhere |

Root tests stay audit-clean: fake-agent.mjs remains plain lint-clean .mjs under
SCAN_DIRS (audit-mandate.mjs:27); plugin tests live under opencode-plugin/tests
and are never picked up by root vitest (root include tests/**, root
vitest.config.ts:6) nor by audit:mandate.

## 3. fake-agent `activity` scenario - wire spec (implementable as written)

File: tests/fake-agent/fake-agent.mjs (w8 owns it; README table updated in the
same commit). Add `"activity"` to PROMPT_SCENARIOS (fake-agent.mjs:51-63); it
is a prompt scenario, so it is mutually exclusive with the other prompt
scenarios; modifiers `late-updates` and `log-requests` compose with it. New
runActivity(ctx, sessionId, cwd) dispatched from the session/prompt switch
(:733-758). All notifications use sendUpdate (ctx.client.notify
methods.client.session.update, { sessionId, update }) :214-216. Thought
marker constant: `const THOUGHT_MARKER = "thought-marker-7f3a9c";` Canary
secret: `const CANARY_SECRET = "sk-testcanary1234567890abcdef";` (matches
/sk-[A-Za-z0-9_-]{8,}/, redact.ts:25).

Sequence (each step awaited; delay(5) between steps unless noted; before each
delay, if session.cancelled then run the cancel tail below and return):

1. agent_thought_chunk: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: THOUGHT_MARKER + " internal reasoning never shown" }, messageId: "msg-act-thought-1" }. recordEvent("activity_thought_sent", { marker: THOUGHT_MARKER }).
2. agent_thought_chunk again with the same marker, messageId "msg-act-thought-2" (two consecutive thoughts exercise reasoning dedupe).
3. agent_message_chunk x3 via textChunk("msg-act-1", part) for parts ["Activity ", "alpha ", "beta."] (messageId constant "msg-act-1").
4. tool_call: { sessionUpdate: "tool_call", toolCallId: "tc-act-1", title: "Edit src/hello.ts", name: "edit", kind: "edit", status: "in_progress", locations: [{ path: toolPath }], rawInput: { path: toolPath } } where toolPath = join(cwd, "src", "hello.ts") (same as runStream :291).
5. tool_call_update: { sessionUpdate: "tool_call_update", toolCallId: "tc-act-1", status: "in_progress", content: [ { type: "diff", path: toolPath, oldText: "const value = 1;\n", newText: "const value = 2;\nconst extra = 3;\n" } ] }.
6. tool_call_update: { sessionUpdate: "tool_call_update", toolCallId: "tc-act-1", status: "completed", content: [ { type: "content", content: { type: "text", text: "Updated " + CANARY_SECRET } }, { type: "diff", path: toolPath, oldText: "const value = 2;\nconst extra = 3;\n", newText: "const value = 2;\nconst extra = 4;\n" } ], rawOutput: { ok: true } }. (CANARY_SECRET in the content text exercises redaction on the wire.)
7. plan: { sessionUpdate: "plan", entries: [ { content: "Inspect the project", status: "completed", priority: "high" }, { content: "Apply the edit", status: "in_progress", priority: "medium" }, { content: "Run tests", status: "pending", priority: "low" } ] }.
8. plan_update (items): { sessionUpdate: "plan_update", plan: { type: "items", planId: "plan-act-1", entries: [ ...same three entries with "Apply the edit" -> completed and "Run tests" -> in_progress ] } }.
9. plan_update (markdown): { sessionUpdate: "plan_update", plan: { type: "markdown", planId: "plan-act-1", content: "# Plan markdown " + THOUGHT_MARKER } } - must map to NO event (acp-mapping.md table row 7) and the marker must never appear.
10. usage_update x2 back to back: { sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.41, currency: "USD" } } then { ... used: 1234, size: 200000, cost: { amount: 0.42, currency: "USD" } } (exercises usage throttle/dedupe; final value wins).
11. Permission request mid-stream, exactly like runPermission :346-390: ctx.client.request(methods.client.session.requestPermission, { sessionId, toolCall: { toolCallId: "tc-act-2", title: "Execute: npm test", kind: "execute", status: "pending" }, options: [allow_once, allow_always, reject_once] as in :340-344 }); request.catch(() => undefined); await it (no perm-during-cancel here; the cancel tail below covers cancel-during-permission if combined); recordEvent("permission_outcome", ...) as :390. If outcome is cancelled/non-allow -> send textChunk("msg-act-1", "Permission denied.") and return { stopReason: "refusal" }.
12. tool_call: { sessionUpdate: "tool_call", toolCallId: "tc-act-2", title: "Execute: npm test", name: "bash", kind: "execute", status: "in_progress" } then tool_call_update { toolCallId: "tc-act-2", status: "completed" }.
13. notice: { sessionUpdate: "notice", severity: "warning", title: "Disk almost full", description: "token=" + CANARY_SECRET } (redaction canary in a notice) and one { severity: "info", title: "FYI" } (must map to NO event).
14. textChunk("msg-act-1", " Done.") then return { stopReason: "end_turn" }.

Cancel tail (checked before every delay; mirrors runCancel :539-560 plus
late-updates :545-553): if session.cancelled -> recordEvent("cancel_observed", { step }) ; if hasScenario("late-updates") send two more agent_message_chunk ("late 1", "late 2", messageId "msg-act-late") with delay(50) between and recordEvent("late_updates_sent", { count: 2 }); return { stopReason: "cancelled" }.

Expected normalized sequence for assertions (after publisher; lifecycle from
the facade): invocation_started, process_started, acp_initialized,
session_created, prompt_submitted, reasoning_activity{active:true} (publisher
collapses the two consecutive into one), assistant_chunk (coalesced deltas
"Activity alpha beta."), tool_started{tc-act-1}, tool_updated{tc-act-1,
diff#1}, tool_completed{tc-act-1, diff#2 with [redacted] canary},
plan_updated{3 entries}, plan_updated{updated entries} (the markdown
plan_update produces NO event), usage_updated (deduped to the last value),
permission_requested + permission_approved|rejected|timed_out (informational),
tool_started{tc-act-2}, tool_completed{tc-act-2}, warning{Disk almost full,
[redacted] canary} (info notice: no event), assistant_chunk " Done.",
assistant_completed, reasoning_activity{active:false}, completed{end_turn}.
Cancel variant: ... cancelling, cancelled; the two late chunks produce NO
events (post-terminal drop); FAKE_AGENT_EVENTS has cancel_observed +
late_updates_sent.

Cross-checks for tests: FAKE_AGENT_LOG contains initialize, session/new,
session/prompt (and session/cancel in the cancel variant); grep of every
emitted RPC event JSON + store snapshot + plugin log for THOUGHT_MARKER and
CANARY_SECRET must find only [redacted] for the secret and nothing for the
marker.

## 4. Grep-assertion list (enumerated; implemented as vitest fs-scan tests)

Scope A - opencode-plugin/src/tui/** (and root src/tui/** for the core side):
forbidden patterns (any match fails):
- /\bfrom\s+["']opencode-acp-client/ and /\bimport\s+["']opencode-acp-client/
  and /import\s*\(\s*["']opencode-acp-client/ (never import the facade)
- /child_process/, /\bspawn\s*\(/, /\bexecFile?\s*\(/, /\bexecSync\s*\(/,
  /\bspawnSync\s*\(/, /node:net/, /node:http/, /\.listen\s*\(/ (never spawn,
  never open a listener)
- thought-content field names outside the mapper: /agent_thought_chunk/,
  /thoughtText|thought_text|reasoningText|reasoning_text/ - allowed ONLY in
  opencode-plugin/src (none) and src/vibe/activity.ts (the single mapping
  point) and tests.
Current negative evidence: grep child_process|spawn|opencode-acp-client over
src/tui/ matches only the APP_NAME constant string at src/tui/types.ts:20.

Scope B - redaction/payload assertions (opencode-plugin/src/activity/** and
src/vibe/activity.ts):
- both sanitize call sites exist: src/vibe/activity.ts and
  opencode-plugin/src/activity/sanitize.ts each reference SecretRedactor /
  DEFAULT_REDACTION_PATTERNS, an ANSI-strip regex, a control-char regex, and
  the caps 4000 / 20000 / 200 / 1000.
- no disk: /storage\.store/, /writeFile|appendFile|writeFileSync/ must not
  appear in opencode-plugin/src/activity/** or opencode-plugin/src/tui/**
  (storage.memory allowed for pure UI state only).
- /MISTRAL_API_KEY/, /\.vibe/, /keytar|libsecret|secret-tool/ must not appear
  in opencode-plugin/src/** (same rules as audit-mandate.mjs:32-66, enforced
  plugin-locally because SCAN_DIRS excludes opencode-plugin/).

Scope C - root: tests/unit/vibe-imports.test.ts keeps proving no src/vibe
module reaches src/tui or src/cli (sole import-direction enforcement,
eslint carries mandate rules only).

## 5. Open items delegated to other W1 tasks (recorded requirements)

- w1-rpc (e): does 2.4.1 scope rpc event delivery per location/session? Until
  answered, this document claims broadcast-to-all-clients and relies on content
  sanitization (section 1.5). w1-rpc (f): any rpc payload size limit? The
  plugin-side caps bound emitted size regardless.
- w1-tui-api (h): the exact non-billable headless/pty recipe for asserting a
  TUI plugin loaded, panel claimed, slash registered - reused by the loading
  tests and by the broken-tui-entry isolation case.
- W2 must lock the numeric total-memory byte budget (section 1.7 proposal:
  32 MiB) and the publisher's reasoning-collapse rule (section 3).

## 6. Gates and hygiene for every test named above

- Non-billable: fake-agent only; never send a model prompt; never
  `opencode run --prompt`; raw curl to serve gets 401 - use `opencode api` or
  @opencode/client (testing.md section 4).
- Env isolation: OPENCODE_CONFIG_DIR, OPENCODE_DB (file path), XDG_DATA_HOME,
  XDG_CACHE_HOME, XDG_STATE_HOME into a /tmp/opencode/<pid> throwaway; plugin
  configured only via the throwaway project opencode.json; never `plugin
  add/remove`; assert md5 of the global config unchanged before==after
  (loading.test.ts:99-101,180,282,332).
- Temp dirs only; assert no orphan processes (SIGKILL + isAlive pid probe,
  execute-harness.ts:42-50, client-runner.mjs pattern).
- Timeouts: root vitest 30 s; plugin vitest 30 s with fileParallelism:false;
  boot/loading files may raise a bounded per-test timeout locally.
- ASCII only; one conventional commit per implementing task with full gates.
