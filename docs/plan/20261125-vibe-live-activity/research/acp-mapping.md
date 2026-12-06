# ACP -> ActivityEvent mapping research (w1-acp-mapping)

Plan 20261125-vibe-live-activity, HEAD dfd9316. Read-only research; this file is
the only artifact. Sources: `@agentclientprotocol/sdk` v1 typings
(`node_modules/@agentclientprotocol/sdk/dist/v1/schema/types.gen.d.ts`),
`src/acp/client.ts`, `src/state/reducer.ts`, `src/core/state.ts`,
`src/core/permissions.ts`, `src/permissions/types.ts`, `src/session/manager.ts`,
`src/state/store.ts`, `src/vibe/index.ts`, `src/logging/{index,redact}.ts`,
`opencode-plugin/src/{execute,progress,permission-bridge}.ts`,
`tests/fake-agent/fake-agent.mjs`, plan `architecture.md` sections 5 and 9.

## 1. Source surfaces (with citations)

- SDK v1 `SessionUpdate` union: types.gen.d.ts:2455-2493 - 19 variants:
  `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`,
  `tool_call`, `tool_call_update`, `plan`, `plan_update`, `plan_removed`,
  `available_commands_update`, `current_mode_update`, `config_option_update`,
  `session_info_update`, `usage_update`, `notice`, `compaction_update`,
  `compaction_summary_chunk`, `subagent_update`, `session_message`,
  `session_message_chunk`.
  Payload shapes: `ContentChunk` (2501: `{content: ContentBlock, messageId?}`),
  `ToolCall` (2532: `{toolCallId, title, name?, kind?, status?, content?,
  locations?, rawInput?, rawOutput?}`), `ToolCallUpdate` (140: patch fields),
  `ToolCallContent` (220: `content` | `diff` | `terminal` | `session`),
  `Diff` (515: `{path, oldText?, newText}`), `ToolKind` (203),
  `ToolCallStatus` (211: pending|in_progress|completed|failed),
  `Plan`/`PlanEntry` (2637/2592: `{entries: [{content, priority, status}]}`),
  `PlanUpdate` (2728: `{plan: {type:"items", planId, entries} |
  {type:"markdown", planId, content, path?}}`), `PlanRemoved` (2747: `{planId}`),
  `UsageUpdate` (2927: `{used, size, cost?: {amount, currency}}`),
  `Notice` (2966: `{severity, title, description?}`),
  `CompactionUpdate` (3008), `CompactionSummaryChunk` (3038),
  `SubagentUpdate` (3243), `SessionMessage` (3315), `SessionMessageChunk` (3368).
- Client event surface: `SessionUpdateEvent {sessionId, update, raw}`
  (src/acp/client.ts:75-79), listeners `onUpdate` (client.ts:205-210),
  notification dispatch `session/update` -> listeners (client.ts:439-452).
- Reducer variant switch: src/state/reducer.ts:987-1054. Diff content items:
  reducer.ts:541-557 (`{type:"diff", path, oldText, newText}` + added/removed
  counts). Chunk handling: reducer.ts:428-459 (`applyChunk`; thought kind at
  441-447). Tool call: reducer.ts:660-706 (`applyToolCall`),
  createToolCallSegment 581-607, patchToolCallSegment 609+, kind/status maps
  474-487, locations 489-499. Plan: mapPlanEntries 708-724, applyPlan 726-743,
  applyPlanUpdate 745-761 (markdown -> recordUnknown), applyPlanRemoved
  763-779. Usage: applyUsage 834-860. Notice: applyNotice 869-883
  (usage-titled notice upserts onto the usage segment). Unknown tags:
  reducer.ts:1048-1053 (recordUnknown).
- View model: src/core/state.ts - `PlanEntry {content,status,priority}` (:92-96),
  `DiffSegment {path,oldText,newText,added,removed}` (:82-90),
  `ContextUsage {contextUsed,contextSize,cost}` (:163-169),
  `StopReason` (src/core/types.ts:30-35), `ToolCallStatus` incl. client-side
  "cancelled" (types.ts:57-62).
- Facade: src/vibe/index.ts - options :49-82, `VibeAgent` :84-112,
  createVibeAgent :124-389 (spawn :295-302, `client.start()` ledger :311,
  `onEvent` wiring :335-342, `onDisconnect` :343-359, permission subscribe
  :360-366, dispose :162-206, catch :384-388), runTask :227-244,
  cancel :218-225, createSession :246-247.
- Session manager: src/session/manager.ts - newSession :147-189,
  prompt :192-252, cancel :259-282 (local settle "cancelled" after
  cancelTimeoutMs :274-281), completePrompt :430-443 (`stopReason`, usage),
  failPrompt :445-463, routeUpdate :475-485 (foreign-session updates dropped).
- Permission stream: src/permissions/types.ts:33-38
  (`request` / `resolved {requestId, outcome}` / `timeout {requestId}`),
  `PendingPermission` (src/core/permissions.ts:29-41: `{id, sessionId,
  toolCall {toolCallId,title,name,kind}, options, dangerous, receivedAt}`),
  `PermissionOutcome` (permissions.ts:43-49: selected|cancelled|timeout).
- d18b70b turn-closed gate: src/state/store.ts - `turnClosed` flag :88,
  drops in applyUpdate :127 and applyNotification :140, set in cancel() :190,
  cleared in setSessionInfo :178 and beginTurn :193-194. Facade `onEvent`
  (index.ts:335-342) still forwards post-cancel updates to consumers -
  documented deviation; the activity emitter drops them itself (section 5).
- Redactor: src/logging/redact.ts - `SecretRedactor`,
  `DEFAULT_REDACTION_PATTERNS`, `REDACTED` (:19-45); re-exported by
  src/logging/index.ts:3-7 but NOT yet by src/vibe/index.ts (delta, section 6).
- Plugin: opencode-plugin/src/execute.ts:164-180 (createAgent options with
  onEvent :168-171, createSession :175, runTask :180), progress.ts:113-154
  (emitProgress switch; thought text forwarded at :117-120 - to be replaced,
  section 4).

## 2. TOTAL mapping table: SessionUpdate variants -> ActivityEvent

Mapper location (new): `src/vibe/activity.ts`, fed from the same
`client.onUpdate` path as `onEvent` (additive `onActivity`). Every event:
`{invocationId, at, type, ...payload}` plus `sessionId` where the source has it.

| # | SDK variant (types.gen.d.ts) | Reducer citation | ActivityEvent | Payload extraction |
|---|---|---|---|---|
| 1 | user_message_chunk | reducer.ts:988-989 | IGNORED | - (echo of our own prompt; not activity) |
| 2 | agent_message_chunk | reducer.ts:990-991, 428-459 | assistant_chunk | `{delta}` = content.text when content.type==="text"; non-text blocks IGNORED (reducer keeps them as inert unknown segments, 383-399); capped 4000 |
| 3 | agent_thought_chunk | reducer.ts:992-993 | reasoning_activity | `{active:true}` ONLY; text DISCARDED at mapper (section 4) |
| 4 | tool_call | reducer.ts:994-996, 581-607 | tool_started | `{toolCallId, title (cap 200, default "Tool call"), kind (mapToolKind 474-476, default "other"), status (default "pending")}` |
| 5 | tool_call_update | reducer.ts:995-996, 609-658 | status-dependent: completed -> tool_completed `{toolCallId}`; failed -> tool_failed `{toolCallId, message?}` (from rawOutput excerpt or content text, cap 1000); pending/in_progress -> tool_updated `{toolCallId, status, title?, kind?}` | plus diff/locations: content[].type==="diff" -> `diff {path, oldText, newText, added, removed}` (reducer.ts:541-557), each of oldText/newText capped so total <= 20000; `path` = diff.path else locations[0].path (489-499); content[].type==="terminal" -> terminalId IGNORED for display; type==="session" IGNORED (reducer.ts:563-566) |
| 6 | plan | reducer.ts:997-998, 726-743 | plan_updated | `{entries: [{content,status,priority}]}` full replacement; status normalized to pending/in_progress/completed, priority default medium (mapPlanEntries 708-724); cap 100 entries x 500 chars |
| 7 | plan_update | reducer.ts:999-1000, 745-761 | items -> plan_updated (same as #6); markdown -> IGNORED | markdown has no entries; reducer records it as unknown (758) - no event |
| 8 | plan_removed | reducer.ts:1001-1002, 763-779 | plan_updated | `{entries: []}` |
| 9 | available_commands_update | reducer.ts:1003-1007 | IGNORED | - |
| 10 | current_mode_update | reducer.ts:1008-1013 | IGNORED | - (mode is client-owned; view model makes an info notice) |
| 11 | config_option_update | reducer.ts:1014-1018 | IGNORED | - |
| 12 | session_info_update | reducer.ts:1019-1021, 819-832 | IGNORED | - (title lives in the view model only) |
| 13 | usage_update | reducer.ts:1021-1022, 834-860 | usage_updated | `{contextUsed: used, contextSize: size, cost: {amount, currency} | null}` (ContextUsage, core/state.ts:163-169) |
| 14 | notice | reducer.ts:1023-1024, 869-883 | severity "error" -> error `{message: title + description?}`; "warning" -> warning `{message}`; "info"/other -> IGNORED | message cap 1000 |
| 15 | compaction_update | reducer.ts:1025-1033 | status "failed" -> error `{message: error ?? title}`; "cancelled" -> warning; in_progress/completed -> IGNORED | title `Context compaction: <status>` (1030) |
| 16 | compaction_summary_chunk | reducer.ts:1034-1035, 885+ | IGNORED | summary text is not thought, but not in the event vocabulary; default ignored per architecture.md section 9 |
| 17 | subagent_update | reducer.ts:1036-1043 | IGNORED | view model keeps an info notice only |
| 18 | session_message | reducer.ts:1044-1045 | IGNORED | inter-session transcript; out of scope |
| 19 | session_message_chunk | reducer.ts:1046-1047 | IGNORED | inter-session transcript; out of scope |
| - | unknown tag (default branch) | reducer.ts:1048-1053 | IGNORED | already audited as UnknownSegment in the view model; no activity event |

Assistant completion: the mapper accumulates `assistant_chunk` deltas per turn;
at prompt settle the facade emits `assistant_completed {text}` (concatenated
deltas, capped 4000) before the terminal lifecycle event. `reasoning_activity
{active:false}` is emitted at the same settle point after `{active:true}` chunks.

## 3. TOTAL mapping table: facade lifecycle points -> ActivityEvent

Emitted by the facade itself in `createVibeAgent` / `runTask` / `cancel` /
`dispose`, all carrying `invocationId` (section 6).

| Facade point | Source citation | ActivityEvent | Payload |
|---|---|---|---|
| createVibeAgent entry | src/vibe/index.ts:124-132 | invocation_started | `{}` (invocationId minted here via crypto.randomUUID) |
| processManager.spawnAgent resolves | index.ts:295-302; handle.pid (core/process.ts:51) | process_started | `{pid}` |
| client.start() resolves ledger | index.ts:311; CapabilityLedger (client.ts:66-73) | acp_initialized | `{protocolVersion: 1, agentInfo: {name, version, title?}}` |
| createSession() resolves | index.ts:246-247; manager.ts:147-189 | session_created | `{sessionId, cwd}` |
| runTask submit (after signal.throwIfAborted) | index.ts:227-240; manager.ts:192-252 | prompt_submitted | `{}` (resets the emitter's terminal flag; mirrors store.beginTurn, store.ts:193) |
| prompt settles normally | manager.ts:430-443 | completed | `{stopReason}` + assistant_completed/reasoning_activity{active:false} flushed first |
| runTask signal abort -> cancel() | index.ts:218-244; manager.ts:259-282, 445-455 | cancelled | `{}` (local settle after cancelTimeoutMs is still "cancelled") |
| prompt rejects / createSession or spawn fails | manager.ts:445-463; index.ts:384-388 | failed | `{message}` (cap 1000) |
| permission manager events | src/permissions/types.ts:33-38; index.ts:360-366 | permission_requested / permission_approved / permission_rejected / permission_timed_out | `{requestId, toolCallId, title, kind}` from PendingPermission (core/permissions.ts:29-41); request->requested, resolved outcome selected->approved, cancelled->rejected, timeout->timed_out. Informational only; the OpenCode bridge (permission-bridge.ts) stays the approval path |
| dispose / disconnect / process exit | index.ts:162-206, 343-359; DisconnectEvent (client.ts:86-90); ExitInfo (core/process.ts:44-48) | process_exited; on unintentional disconnect also failed first | process_exited `{code, signal, at, intentional}` from DisconnectEvent.exit |
| retrying | (no v1 source today) | retrying | reserved in the union `{attempt, message?}`; emitted by no current path - kept for the RPC schema vocabulary |

Ordering rule: terminal event (completed/cancelled/failed) is emitted after the
final assistant_completed / reasoning_activity flush (architecture.md section 8:
final text chunk always flushed before any terminal event).

## 4. Thought-exclusion point (DoD 16, GLOBAL adjudication)

- Mapping layer (new `src/vibe/activity.ts`): in the switch over
  `event.update.sessionUpdate`, the `agent_thought_chunk` case emits
  `reasoning_activity {active: true}` and NEVER reads `update.content` -
  the text is discarded at this single point, before sanitize/caps. No other
  code path may reintroduce it; a grep test asserts no thought-content field
  names outside the mapping module (plan.yaml section on grep assertions).
- progress.ts replacement (opencode-plugin/src/progress.ts:117-120): today
  `case "agent_thought_chunk"` shares the `agent_message_chunk` branch and
  forwards capped text as `Vibe: <text>`. Replace with a separate case:
  `case "agent_thought_chunk": offer("reasoning", "Reasoning"); return;`
  (neutral indicator, no text; `chunkText` is never called for thoughts).
- Proving tests: (a) unit `tests/unit/vibe-activity*.test.ts` drives every
  variant through the mapper and asserts no thought string appears in any
  emitted event; (b) fake-agent integration: `tests/fake-agent/fake-agent.mjs`
  stream scenario emits an `agent_thought_chunk` with text at :279-281, driven
  through `createVibeAgent` with `onActivity`, asserting the sequence contains
  `reasoning_activity` and that the thought text appears in no event
  (FAKE_AGENT_LOG/FAKE_AGENT_EVENTS cross-check); (c) e2e `activity` scenario
  through the real plugin execute path asserting the published RPC sequence;
  (d) progress unit test asserting the thought case sends the neutral status
  and never `Vibe: <thought text>`.

## 5. Post-terminal drop rule vs the d18b70b gate

store.ts:88/127/140/190 keeps the view model closed after cancel, and
setSessionInfo/beginTurn (:178/:193) reopen it - that gate stays authoritative
and untouched. But the facade's `onEvent` wiring (index.ts:335-342) forwards
even post-cancel updates (documented deviation). Therefore the activity
emitter keeps its own `terminal` flag: set when completed/cancelled/failed/
process_exited is emitted; while set, all mapper outputs from `onEvent` are
dropped (late notifications cannot reopen a closed invocation); reset at
prompt_submitted (the runTask entry) and at session_created. No change to
`onEvent` itself or to consumer A (execute.ts:168-171 keeps runLog +
progress).

## 6. Additive facade delta (no change to onEvent / consumer A)

1. `VibeCoreOptions` += `readonly onActivity?: (event: ActivityEvent) => void`
   (index.ts:49-82 area); wired next to the existing `onEvent` push at
   :334-342, same try/catch + logger pattern.
2. `VibeAgent` += `readonly invocationId: string`; minted once per
   createVibeAgent via `crypto.randomUUID()` and emitted as the first event
   `invocation_started`.
3. Re-export from src/vibe/index.ts:
   `export { SecretRedactor, DEFAULT_REDACTION_PATTERNS, REDACTED } from "../logging/index.js";`
   (logging/index.ts:3-7 already exports them; w3 adds the facade re-export).
4. Post-terminal drop rule in the emitter (section 5).
5. `src/vibe/activity.ts` (new) holds the mapper + sanitize (SecretRedactor +
   ANSI strip + control-char removal + caps) and the ActivityEvent union; it
   imports only core/logging/acp/state types, so
   tests/unit/vibe-imports.test.ts (BFS from src/vibe/index.ts, sole
   import-direction enforcement) stays green - no tui/cli imports.

## 7. ActivityEvent TS union (core, src/vibe/activity.ts)

```ts
interface ActivityEventBase {
  readonly invocationId: string;
  readonly at: number;            // ms epoch
  readonly sessionId?: string;   // ACP session id where the source has one
}
type LifecycleEvent =
  | (ActivityEventBase & { type: "invocation_started" })
  | (ActivityEventBase & { type: "process_started"; pid: number })
  | (ActivityEventBase & { type: "acp_initialized";
      protocolVersion: number; agentName: string; agentVersion: string })
  | (ActivityEventBase & { type: "session_created"; sessionId: string; cwd: string })
  | (ActivityEventBase & { type: "prompt_submitted" })
  | (ActivityEventBase & { type: "completed"; stopReason: string })
  | (ActivityEventBase & { type: "cancelled" })
  | (ActivityEventBase & { type: "failed"; message: string })
  | (ActivityEventBase & { type: "process_exited";
      code: number | null; signal: string | null; intentional: boolean });
type AssistantEvent =
  | (ActivityEventBase & { type: "assistant_chunk"; delta: string })
  | (ActivityEventBase & { type: "assistant_completed"; text: string })
  | (ActivityEventBase & { type: "reasoning_activity"; active: boolean }) // NO text field exists
  | (ActivityEventBase & { type: "plan_updated";
      entries: ReadonlyArray<{ content: string; status: "pending" | "in_progress" | "completed";
                              priority: "low" | "medium" | "high" }> });
interface ToolDiff { path: string; oldText: string | null; newText: string;
                      added: number; removed: number }
type ToolEvent =
  | (ActivityEventBase & { type: "tool_started"; toolCallId: string;
      title: string; kind: string; status: string })
  | (ActivityEventBase & { type: "tool_updated"; toolCallId: string;
      status?: string; title?: string; kind?: string;
      path?: string; diff?: ToolDiff })
  | (ActivityEventBase & { type: "tool_completed"; toolCallId: string })
  | (ActivityEventBase & { type: "tool_failed"; toolCallId: string; message?: string });
type PermissionEvent_ =
  | (ActivityEventBase & { type: "permission_requested"; requestId: string;
      toolCallId: string; title: string; kind: string })
  | (ActivityEventBase & { type: "permission_approved"; requestId: string;
      toolCallId: string; title: string; kind: string })
  | (ActivityEventBase & { type: "permission_rejected"; requestId: string;
      toolCallId: string; title: string; kind: string })
  | (ActivityEventBase & { type: "permission_timed_out"; requestId: string;
      toolCallId: string; title: string; kind: string });
type UsageDiagEvent =
  | (ActivityEventBase & { type: "usage_updated"; contextUsed: number;
      contextSize: number; cost: { amount: number; currency: string } | null })
  | (ActivityEventBase & { type: "retrying"; attempt: number; message?: string })
  | (ActivityEventBase & { type: "warning"; message: string })
  | (ActivityEventBase & { type: "error"; message: string });
type ActivityEvent = LifecycleEvent | AssistantEvent | ToolEvent |
  PermissionEvent_ | UsageDiagEvent;
```

Payload caps (applied in the mapper before `onActivity`; all strings
JSON-serializable, ANSI-stripped, control chars removed, redacted):
TEXT_CAP = 4000 (delta/text/message), DIFF_CAP = 20000 (oldText+newText),
TITLE_CAP = 200, PLAN: max 100 entries x 500 chars each.

## 8. JSON schema for RPC payloads (opencode-plugin/src/rpc.ts event schema)

One JSON-Schema object, `additionalProperties: false` per variant via
`oneOf`/`allOf`+`required` on the shared base:

- base: `{ invocationId: {type:"string", minLength:1},
  at: {type:"number"}, sessionId: {type:"string"},
  type: {type:"string", enum:[ ...all 25 types... ]} }`
- per-type payload properties exactly as the TS union above; `diff` object
  `{path: string, oldText: string|null, newText: string, added: integer,
  removed: integer}` with maxLength 20000 on oldText/newText,
  maxLength 4000 on delta/text/message, 200 on title, plan entries
  maxItems 100, entry content maxLength 500; `cost` `{amount: number,
  currency: string}` nullable; `entries[].status` enum
  [pending,in_progress,completed], `priority` enum [low,medium,high].
- Note: `reasoning_activity` has exactly `{active: boolean}` - no string
  payload property exists, which is what makes thought exclusion
  schema-enforceable (a payload with text fails validation).

## 9. IGNORED summary

IGNORED variants: user_message_chunk, plan_update:markdown, plan payload
otherwise mapped, available_commands_update, current_mode_update,
config_option_update, session_info_update, notice severity info,
compaction_update in_progress/completed, compaction_summary_chunk,
subagent_update, session_message, session_message_chunk, unknown tags;
non-text content blocks inside agent_message_chunk; tool content of type
terminal/session. `retrying` is in the union but emitted by no v1 path.
