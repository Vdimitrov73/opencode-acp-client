# Implementation Roadmap - PVLPM/opencode-vibe-agent vs. our vibe-acp

Status: AUTHORITATIVE ROADMAP (created 2026-12-11). No enhancements are implemented by
this document. Source review: in-depth comparison of PVLPM/opencode-vibe-agent v0.4.2
(commit `52f4a7c`, cloned read-only for the review) against this repository at
`a5ce06a feat: persistent Vibe sessions for the vibe-agent provider (Tier 2)`.

Location note: authored in Plan mode at
`/home/vlad/.opencode/plan/implementation-roadmap.md`, then saved here as the
permanent home. This copy is authoritative; update it in the same commit as any
implementation it tracks (section 8).

How to use this document:

- Section 5 is the normative recommendation list (R1-R18). Do not implement from
 memory of the review; implement from here.
- Section 8 is the per-recommendation tracking record. Update it in the same commit
 as the implementation.
- Section 9 gives phase completion criteria. A phase is done only when its criteria
 and the repo gates (build, typecheck, lint, unit, integration, audit:mandate) pass.
- Section 11 records verified corrections to the original review. Where this roadmap
 and the review disagree, this roadmap (verified against the tree) wins.

---

## 1. Executive summary of the review

PVLPM is a single-purpose OpenCode V2 provider plugin (~15,077 LOC, 34 files,
Bun + Effect + `@agentclientprotocol/sdk ^2.12`). Its centre is
`src/acp/sessions.ts` (5,488 lines): persistent-per-session registry with host-storage
persistence, replay-proven delivery, native fork/rewind lineage, a host-tool MCP
bridge with parked continuations, wake delivery, steer cancellation, elicitation
forms, credential/billing gates, and reconstructed usage/cost - with 44 test files
(~831 cases, mostly fake-agent).

Ours is a three-layer stack: reusable ACP core + standalone CLI/TUI (`src/acp`,
`src/process`, `src/session`, `src/tui`), a delegate tool plugin with Live Activity
panel (`opencode-plugin/`), and a provider plugin (`opencode-vibe-provider/`, 10
files) over the shared facade `opencode-acp-client/vibe`. Our provider has Tier-1
deterministic compaction and Tier-2 persistent sessions (in-memory registry,
seed-then-incremental, `/compact` mirror, idle retire/resume, poison-on-error) but
lacks most of PVLPM's host-integration surface.

Conclusion: PVLPM is far ahead on provider-host integration depth; ours is ahead on
product surface and safety architecture. Most gaps are adoptable incrementally into
`opencode-vibe-provider/src/sessions.ts` / `language-model.ts` without a rewrite.

## 2. Architecture overview (both sides)

### 2.1 PVLPM (reference architecture)

- One plugin (`src/plugin.ts`, 1,447 lines): provider transform + reload (`:420`),
 AI-SDK hook (`:444`), session hooks `model.request`/`title`/`retry`/`compaction`/
 `context` (`:456-562`), storage-backed catalogue cache (6 h TTL,
 `CATALOG_VERSION=8`, keyed to binary+version, `:788-829`), `Symbol.for` generation
 router (`src/runtime/router.ts:23-47`).
- One child per OpenCode session, Job Object (win32, proven assignment) or POSIX
 process group (`src/runtime/process.ts:260-309`); one prestart spare
 (`sessions.ts:3383-3630`).
- Stream-only language model (`doGenerate` throws, `language-model.ts:57-63`);
 `convert.ts:92 make()` maps ACP updates to stream parts incl. reasoning,
 provider-executed tools, synthetic `todowrite` from `plan`, bridged host-calls.
- Dedicated `vibe-agent.json` (`src/settings.ts:41-52,411`): `containment`,
 `allowPayg`, `thinking`, `thinkingByModel` refused from project plugin options.
- One `Notifier` -> stderr + bounded log file (1 MiB rotate / 2 MiB ceiling,
 `src/log.ts:29-46`) + toasts over `rpc.opencode-vibe-agent.notice`
 (`src/notices.ts:222-241`).

### 2.2 Ours (current architecture - preserve)

- Facade `createVibeAgent` (`src/vibe/index.ts:174`) wraps `ProcessManager`
 (spawn array, `shell:false`, POSIX detached group / win32 `taskkill /T`,
 `src/process/manager.ts:129-138`, `src/process/kill.ts:16-45`), `AcpClient`
 over the official SDK (`src/acp/client.ts:143`), `SessionManager`
 (`src/session/manager.ts:99`), `PermissionManager`, state reducer/activity
 emitter (`src/vibe/activity.ts`, 985 lines).
- Provider: discovery-with-placeholder (`discovery.ts:77`), catalogue/admin limits
 (`limits.ts:68`), deterministic compaction (`compaction.ts:103`, adapted from
 PVLPM under MIT), in-memory `SessionRegistry` (`sessions.ts:194`).
- Delegate plugin (`delegate_to_mistral_vibe`, `opencode-plugin/src/index.ts:32`)
 with semaphore, progress/result, activity RPC/panel (`opencode-plugin/src/rpc.ts`,
 `tui/`). No PVLPM equivalent.

### 2.3 Key verified divergence

PVLPM advertises no fs/terminal (`client.ts:356-362`). Ours defaults to advertising
both (`src/acp/client.ts:333-352`, `buildAdvertisedCapabilities:658-672`) and
`createVibeAgent` never passes `handlers` (constructed at `src/vibe/index.ts:397-403`
with no `handlers` key - verified). In provider/delegate mode Vibe may therefore use
client fs/terminal (`src/acp/fs.ts`, path-jail only, no OpenCode assert) instead of
native tools. Fix = R4.

## 3. Feature comparison matrix (summary; detail in section 5)

Status of ours vs PVLPM: F=full, P=partial, M=missing.

| # | Feature | Ours | # | Feature | Ours |
|---|---------|------|---|---------|------|
| 1 | Discovery (no prompt) | F | 25 | Tool-call/result stream parts | M |
| 2 | Placeholder degradation | F | 26 | plan->todowrite | M |
| 3 | `_meta.thinking_levels` | P | 27 | Usage output delta | P |
| 4 | Catalogue caching | M | 28 | Usage input occupancy | M |
| 5 | Context limits | F | 29 | Cost tracking | M |
| 6 | Output limits | M | 30 | Finish-reason mapping | P |
| 7 | Alias dedup | F | 31 | Thinking application | P |
| 8 | Runtime resolution | P | 32 | Mode application | M |
| 9 | Persistent sessions | P | 33 | Permission mapping quality | P |
| 10 | Delivery persistence | M | 34 | Host-tools bridge | M |
| 11 | Inflight + replay proof | M | 35 | Wake delivery | M |
| 12 | Stale-turn recovery | M | 36 | Steer cancellation | M |
| 13 | Idle retire/resume | P | 37 | Elicitation forms | M |
| 14 | Prestart spare | M | 38 | Credential/billing gate | M |
| 15 | Native fork/rewind | M | 39 | Image forwarding | M |
| 16 | Foreign catch-up | M | 40 | AGENTS.md dedup | M |
| 17 | Compaction summary | F | 41 | Slash-command unwrap | M |
| 18 | `/compact` mirror | P | 42 | System identity note | P |
| 19 | Title hook | M | 43 | Seed truncation behaviour | P |
| 20 | `generate` refusal | M | 44 | Windows containment | P |
| 21 | Retry veto | M | 45 | Config file w/ security split | M |
| 22 | Generation routing | M | 46 | Diagnostics surfacing | M |
| 23 | Text streaming | F | 47 | Standalone CLI/TUI | ours only |
| 24 | Reasoning streaming | M | 48 | Delegate tool + panel | ours only |

## 4. Phases, order, and dependencies

### Phase 0 - Quick wins (independent, one PR each)

R1 -> R2 -> R3 -> R4 -> R5. No interdependencies except R3/R5 need small facade/core
type extensions first (section 11): `ConfigOption.category`/`_meta` (R3, R8) and
`SessionHandle._meta.workspace_trust` (R5). R4 needs a `VibeCoreOptions` handlers
plumbing change (facade currently cannot pass `AcpClientHandlers`).

### Phase 1 - Provider correctness

R7 (usage occupancy) -> R6 (streaming parts) -> R9 (generation router) -> R8
(catalogue cache; depends on R3's `_meta` plumbing) -> R10 (config file) -> R18
(diagnostics/cost). R10 should land before R12 (billing) because `allowPayg` is a
file-only key. R18's cost surface reuses the delegate plugin's RPC patterns.

### Phase 2 - Durability keystone

R11 (persistent rows + inflight/replay/stale recovery) is the keystone: R15 and R16
presuppose durable rows. R13 (images) must land with or before R11's row schema
freezes, because lineage keys gain per-image hashes and stored hashes must stay
comparable. R12 (billing gate) after R10 and after the mandate decision (section 10, D2).
R14 (elicitation) independent but needs facade handshake-retry support.

### Phase 3 - Host integration

R15 (host-tools bridge, off-by-default) -> R16 (native fork/rewind + catch-up,
depends on R11 journal/covers) -> R17 (prestart spare, last; interacts with R11/R15
fencing).

Dependency graph (edges = "must land before"):

```text
core types (_meta/category) --> R3, R5, R8
R4 --> honest R15 permissions     R10 --> R12
R11 --> R15, R16            R9 --> (any reload-heavy work)
R13 --> R11 row-schema freeze      R11+R15 --> R17
R15 (off) --live verify--> R15 default-on decision (D4)
```

## 5. Recommendations R1-R18 (normative)

Ratings: Usefulness (U) and Complexity (C), 1-10 (C1 = trivial). Every item ends
with its testing requirement; repo testing discipline (fake-agent first, no live
prompt from automation, 30 s timeouts, cleanup assertions) applies throughout.

### R1 - Finish-reason mapping fix - U8 C1 - Phase 0

- PVLPM: `convert.ts:421-432` maps `end_turn/cancelled/refusal/max_turn_requests ->
 stop`, `max_tokens -> length`, else `other`. Deliberate ends never surface as
 provider failure.
- Ours (partial, bug-shaped): `language-model.ts:278-290 toFinishReason` maps
 `refusal/cancelled -> error`, unknown -> `other`; `docs/architecture.md` host
 behaviour: `other` is reported as provider failure.
- Approach: remap exactly as PVLPM; keep `raw` passthrough.
- Affected: `opencode-vibe-provider/src/language-model.ts:278`.
- Testing: unit cases per stop reason in `tests/unit/language-model.test.ts`
 (provider suite); assert no `error`/`other` for deliberate ends.

### R2 - Title hook - U9 C2 - Phase 0

- PVLPM: provider-scoped `title` hook (`title.ts:97-104`) answers from cached Vibe
 `session_info_update` titles with claimed/owned tracking so a user rename wins
 (`sessions.ts:1528-1594`); fallback = first line of first user message.
- Ours: missing; `docs/vibe-provider.md:125` - titles run as ordinary prompts.
- Approach: register `title` hook in `index.ts`; cache titles per session in
 `SessionRegistry`; apply Vibe title only while current title is plugin-owned.
- Affected: `opencode-vibe-provider/src/index.ts` (new hook), new `title.ts` or
 section in `sessions.ts`; `src/vibe/activity.ts` already maps `session_info_update`.
- Testing: unit (fallback cleaning, rename-wins), fake-agent integration titles.

### R3 - thought_level category lookup + first-negotiation write - U6 C2 - Phase 0

- PVLPM: resolve thinking option by ACP `category==="thought_level"` (`client.ts:689`),
 fallback `"thinking"`; first negotiation per child always writes model+thinking
 (Vibe persists both in shared user config - an unwritten value is another
 session's pick); verify/attest returned snapshot (`sessions.ts:3742-3881`).
- Ours: hardcodes `"thinking"` (`language-model.ts:247`, `sessions.ts:300`), writes
 only on change, swallows failures. Core `setConfigOption` confirm is good
 (`manager.ts:262-273`) - keep it.
- Verified prerequisite (section 11): our `ConfigOption` (`src/core/types.ts:102-109`) has
 no `category` field and `mapConfigOptions` drops it; extension required first.
- Approach: add `category` (+ raw `_meta` subset) to core types/mapping; resolve id
 by category; track per-entry `negotiated` flag; stop swallowing thinking errors
 (surface like model errors).
- Affected: `src/core/types.ts`, `src/session/manager.ts` (`mapConfigOptions`),
 `opencode-vibe-provider/src/sessions.ts:292-305`, `language-model.ts:244-253`.
- Testing: stub-agent cases (category resolution, first-write, mismatch refusal).

### R4 - Provider/delegate fs+terminal opt-out - U8 C2 - Phase 0

- PVLPM: advertises neither (`client.ts:356-362`) so Vibe uses native tools under
 OpenCode asserts.
- Ours: facade advertises both by default (section 2.3); `src/acp/fs.ts` handlers are
 jail-only with no permission assert - a permission-coverage hole in plugin modes.
- Approach: add `handlers?: {fs?:..., terminal?:...}` (or boolean switches) to
 `VibeCoreOptions`; pass `fs:false, terminal:false` from provider registry,
 ephemeral path, and delegate plugin. CLI keeps defaults.
- Affected: `src/vibe/index.ts:78,397`, `src/acp/client.ts:101-116,333-352`
 (already supports `handlers.fs===false`), `opencode-vibe-provider/src/sessions.ts`,
 `language-model.ts`, `opencode-plugin/src/execute.ts`.
- Testing: fake-agent integration asserting `clientCapabilities` has no fs/terminal
 in provider/delegate scenarios; CLI capability tests unchanged.

### R5 - Trust-gated AGENTS.md dedup + system identity note - U6 C3 - Phase 0

- PVLPM: strips `Instructions from:` blocks only on exact content match and only
 when Vibe provably loads the file itself - project file requires
 `_meta.workspace_trust.status==="trusted"` from `session/new|load`, VIBE_HOME
 file ungated (`instructions.ts:83-224`); prepends identity/bridge note to seed
 (`config.ts:304-331`).
- Ours: forwards system verbatim (double context: OpenCode renders, Vibe loads);
 short `HEADER` only (`prompt.ts:34-38`).
- Verified prerequisite (section 11): `SessionHandle` (`src/session/types.ts:21-30`) carries
 no `_meta`; `mapModes/mapConfigOptions` drop it. Extension required.
- Approach: expose `workspaceTrust` on handle; port strip logic (content match with
 BOM/CRLF tolerance; anything unmatched travels unchanged); seed-only identity note.
- Affected: `src/session/types.ts`, `src/session/manager.ts`, `src/vibe/index.ts`,
 `opencode-vibe-provider/src/prompt.ts`, `sessions.ts` (seed render).
- Testing: unit matrix (trusted/untrusted/missing `_meta`, match/mismatch, parent
 vs own vs config AGENTS.md); ensure lineage hashes unaffected.

### R6 - Streaming reasoning + tool parts + plan->todowrite - U9 C5 - Phase 1

- PVLPM: `sessions.ts:4041-4216` maps once each - thought->reasoning, tool-call
 announce-once/settle-once (providerExecuted), plan->synthetic `todowrite` pair.
- Ours: text-only (`language-model.ts:228-234`, `prompt.ts:128-137`); facade
 activity layer already reduces these (`src/vibe/activity.ts`) but provider
 doesn't consume it.
- Approach: consume facade `SessionUpdateEvent`s in provider paths; emit
 `reasoning-*`, `tool-call`/`tool-result`, plan->`todowrite` with per-instance tag;
 never emit thought text into prompts (unchanged rule).
- Affected: `opencode-vibe-provider/src/language-model.ts`, `sessions.ts`
 (onEvent), possibly `src/vibe/activity.ts` exports.
- Testing: fake-agent wire scenarios with thought/tool/plan updates; assert single
 announce/settle per call id.

### R7 - Usage occupancy reconstruction - U8 C4 - Phase 1

- PVLPM: `convert.ts:375 lastCallUsage` - input = final internal call's prompt
 (bracket between `usage_update` snapshots, valid only if it reproduces `used`;
 else lower bound `used - turnOutput`); output = reset-safe delta from baseline;
 omitted cacheRead = known 0 (`convert.ts:199-414`).
- Ours: `toUsage` (`language-model.ts:292-315`) reports turn-delta consumption as
 occupancy - wrong shape for OpenCode meter/compaction anchor.
- Approach: per-entry baseline carried across turns/retirement; port bracket +
 lower-bound + carryCounters logic; `cacheWrite` stays unreported (documented).
- Affected: `opencode-vibe-provider/src/sessions.ts` (entry baseline),
 `language-model.ts:292`, `src/session/manager.ts:686-713` stays as reply source.
- Testing: unit arithmetic suite (reset, absent counters, bracket mismatch,
 post-finish snapshot); fake-agent `usage_update` scenario.

### R8 - Catalogue cache + thinking_levels + output limits - U6 C4 - Phase 1

- PVLPM: 6 h cache in host storage keyed by binary+version+schema version
 (`plugin.ts:788-829`); levels from `_meta.thinking_levels` with per-model switch
 only as fallback (`catalog.ts:344,209-222`); `limit.output` from models.dev
 `mistral` record (`limits.ts:155`), default 32,000.
- Ours: re-discovers each activation, `setModel` per alias at discovery
 (`discovery.ts:117-132`), output defaults 0 (`publish.ts:123`).
- Verified prerequisite: `ConfigOptionChoice` (`src/core/types.ts:97-100`) has no
 `_meta`; mapping extension required (shared with R3).
- Approach: cache discovery result (file in config dir or `ctx.storage`, section 11 - 
 storage API verified present: `effect/plugin.d.ts:59`); 6 h TTL + fingerprint;
 read `_meta.thinking_levels`; publish output limit via provider transform
 `editor.get("mistral")`-style read where the host API permits, else keep default
 and document.
- Affected: `opencode-vibe-provider/src/discovery.ts`, `publish.ts`, `index.ts`;
 `src/core/types.ts`, `src/session/manager.ts`.
- Testing: cache hit/miss/expiry/fingerprint-change units; discovery against fake
 agent advertising `_meta.thinking_levels`.

### R9 - Generation router - U7 C3 - Phase 1

- PVLPM: `Symbol.for` global map uuid->runtime (`router.ts:23-47`); `model.request`
 stamps generation header; model resolves per request; no live generation => loud
 refusal, nothing sent.
- Ours: none - after plugin reload a cached language model runs against disposed
 deps/registry.
- Approach: port router (small); stamp header in existing `model.request` hook
 (`index.ts:149-156`); `VibeLanguageModel` resolves via router when header present.
- Affected: new `router.ts`, `opencode-vibe-provider/src/index.ts`,
 `language-model.ts`.
- Testing: reload simulation (register gen A, dispose, register gen B, old model
 instance routes to B or refuses cleanly).

### R10 - Config file with security split - U6 C3 - Phase 1

- PVLPM: `vibe-agent.json` in OpenCode config dir (`settings.ts:113,411`):
 `containment/allowPayg/thinking/thinkingByModel` file-only (refused from cloned
 project `opencode.json` options with a naming warning); closed schema; unknown
 keys ignored + reported once; file wins over options elsewhere.
- Ours: plugin options only (`index.ts:235-261`).
- Approach: port schema/split for our keys (`binary/args/minVersion/
 idleTimeoutMinutes/concurrency` + future `allowPayg/thinking/thinkingByModel/
 hostTools`); keep `concurrency` validation; never throw on bad file.
- Affected: new `settings.ts`, `index.ts:235 readOptions`.
- Testing: settings unit suite (unknown key, bad type, file-only key in options,
 missing file); loading suite unchanged.

### R11 - Persistent rows + inflight/replay/stale recovery - U9 C7 - Phase 2 (keystone)

- PVLPM: storage row `session/<id>` = `{vibeSessionId, seen{count,hash}, messages,
 foreign, journal, wakes, cost, inflight}` (`sessions.ts:391-422`); inflight
 written pre-dispatch (`mark():2701`); acceptance converts; pre-admission codes
 `-32600/-32601/-32602` + stale-turn message => unmark/resend (backoff
 250ms->4s, `dispatch():3168-3244`); any other post-dispatch outcome => unverified,
 proven only by `session/load` replay (count+payload, `confirm():2629`) or refused;
 persist failure => remove row, else refuse session permanently - never risk
 double-run.
- Ours: in-memory only; hashes updated on success; any throw poisons + re-seeds
 (`sessions.ts:355-359`); crash mid-turn leaves no marker.
- Verified: host storage API exists in installed plugin types
 (`opencode-vibe-provider/node_modules/@opencode/plugin/dist/effect/plugin.d.ts:59`
 `storage: StorageDomain`); no current usage in either plugin (grep: no
 `ctx.storage` in `opencode-plugin/src` or `opencode-vibe-provider/src`).
- Approach: port row schema + four writers (mark/acknowledge/unmark/persist) into
 `SessionRegistry`; adapter over `ctx.storage` with in-memory fallback for tests;
 keep poison only for unprovable markers; replay capture during `session/load`
 (facade `load()` currently routes replay into store - add a capture sink).
 Freeze row schema only after R13 decision (image hashes in lineage keys).
- Affected: `opencode-vibe-provider/src/sessions.ts` (turn lifecycle rewrite),
 `index.ts` (storage + dispose), `src/session/manager.ts` (`load` replay hook),
 `src/vibe/index.ts`.
- Testing: stub lifecycle units (pre-admission unmark, stale resend sequence,
 replay-proven vs unproven, persist-failure refusal); fake-agent wire proof:
 marker-before-prompt ordering via `FAKE_AGENT_LOG`, restart-resume without resend.

### R12 - Credential/billing gate - U7 C4 - Phase 2 (after D2 + R10)

- PVLPM: `_identity/read` + `_account/read` before first prompt and after model
 change; fail-closed checks (status ready, plan chat, not Team, key scope
 absent/`vibe`, budget view with literal-boolean `paygEnabled`,
 `decideAllowance:1249-1319`); post-turn re-read; >=100% notice once per period;
 `allowPayg:false` early refusal; `-31001` allowance-vs-rate-limit translation
 (`explained():4001`).
- Ours: none; generic auth mapping only (`src/acp/client.ts:640-653`).
- Approach: generic extension-call plumbing in facade (method allowlist exactly
 `_identity/read`, `_account/read`); checks in registry `control()`-equivalent;
 balance state per entry; error translation at registry boundary. **Prerequisite:
 mandate amendment D2 (section 10)** - metadata only, never credential material, never
 logged/forwarded.
- Affected: `src/vibe/index.ts` (extension request), `src/acp/client.ts`,
 `opencode-vibe-provider/src/sessions.ts`, options via R10.
- Testing: stub identity/account fixtures (each refusal branch, payg notice once
 per period, `-31001` disambiguation by message); fake-agent extension methods.

### R13 - Image forwarding - U7 C5 - Phase 2 (with/before R11 schema freeze)

- PVLPM: real ACP image blocks - accepted types only (png/jpeg/gif/webp), <=10 MiB
 decoded, <=8/prompt (`prompt.ts:112-191`); advertise image only if runtime
 capability AND catalogue `vision!==false`; lineage key = text + sha256 per image;
 unsupported types labelled `not sent: unsupported type`.
- Ours: text-only facade (`manager.ts:327` single text block); attachments degrade
 to labels (`prompt.ts:79-83`); documented `docs/vibe-provider.md:119-121`.
- Approach: extend facade prompt API to content blocks (text+image) without
 breaking delegate string path; forward delivered messages' images only (same
 slice rule as incremental delivery); seed carries images still in history.
- Affected: `src/session/manager.ts` (`prompt`), `src/vibe/index.ts` (`runTask`),
 `opencode-vibe-provider/src/prompt.ts`, `sessions.ts`, `publish.ts` (vision gate),
 `limits.ts` (already parses vision).
- Testing: units (type/size/count gates, key sensitivity to image swap), fake-agent
 wire asserting image blocks; text-only regression for delegate.

### R14 - Elicitation forms - U7 C6 - Phase 2

- PVLPM: advertise `elicitation.form` only with pid-proven local service
 (`forms.ts:275-301`); schema->dock mapping, password-format refusal, `kind`
 selection (`elicitation.ts:47-299`); event-driven wait, 30-min bound, cancel on
 fence/dispose/delete; handshake retry without capability on refusal, new child if
 connection died (`client.ts:346-427`).
- Ours: facade handler seam exists (`acp/client.ts:104,425-436`) but is never wired
 or advertised by provider; `VibeCoreOptions` cannot inject it (verified: no
 `handlers` in facade construction).
- Approach: expose elicitation handler + handshake-retry in facade; port pid-proof
 (needs `@opencode/client` service discovery - dependency decision D3), mapping,
 bounds. Fallback when surface absent: capability stays off (question via R15
 bridge only if bridge on).
- Affected: `src/vibe/index.ts`, `src/acp/client.ts`, new provider
 `elicitation.ts/forms.ts`, `sessions.ts` (form lifecycle), `index.ts`.
- Testing: forms/elicitation units (schema matrix, pid mismatch, timeout/cancel);
 fake-agent elicitation scenario incl. handshake-refusal retry.

### R15 - Host-tools bridge + parks + wakes - U9 C9 - Phase 3 (off by default)

- PVLPM: Vibe-spawned stdio MCP server (`bridge.mjs`) <-> per-generation
 socket/named-pipe NDJSON (`bridge.ts:174,239`), HMAC session token in env only
 (`:274`); advertises host tools minus native duplicates (`config.ts:165-180`);
 park/inject (one per turn), stream ends `finishReason:'tool-calls'`, continuation
 resolved from last `role:"tool"` message (`sessions.ts:4559-4860`);
 `permission.asked` rejection for bridged asks (`:4702`); wakes via `context`
 hook + persisted committed ids (`:4871-4962`); steer cancels live turn (`:5044`).
 ARCH section 6: four integration points verified only against fake agent, never live.
- Ours: none (`docs/vibe-provider.md:116-118`); facade hardcodes `mcpServers: []`
 (`manager.ts:166` new, `:418` load - verified line numbers).
- Approach (staged): (a) facade `mcpServers` plumbing on new/load; (b) bridge
 endpoint + token + `bridge.mjs` child protocol; (c) park/continue + one-per-turn +
 ask rejection; (d) wakes + steer. Ship `hostTools:false` default (D4); live-verify
 before flipping: context-hook wakes, inbox-id == message-id, `permission.asked`
 payload/`source.id`, continuation shape.
- Affected: `src/session/manager.ts`, `src/vibe/index.ts`, new provider
 `bridge.ts` + bridge script, `sessions.ts` (parks/wakes/steer), `index.ts`
 (context hook), R10 settings (`hostTools`).
- Testing: bridge-auth/endpoint/host-tools suites mirroring PVLPM's test names;
 fake-agent end-to-end park->continue; live verification checklist (manual, warned).

### R16 - Native fork/rewind + foreign catch-up - U8 C8 - Phase 3 (depends R11)

- PVLPM: journal `{id,covers}` per entry; fork via `session/fork` at journal id,
 revert via `_rewind/to` (`restoreFiles:false`), anchored from `context`-hook
 message ids + `session/load` replay ids (`sessions.ts:1736-2009`,
 `client.ts:493-520`); foreign (other-provider) turns catch up in one prompt
 (`catchUpOf:1057`); seed last, with visible restart notice.
- Ours: divergence => truncated re-seed (`sessions.ts:169-185`, `prompt.ts:121-126`);
 no `ctx.session.context` read; no fork/rewind in facade.
- Approach: facade methods (fork capability-gated; `_rewind/to` failures fall
 through to seed, never hard error); journal capture in R11 rows; `context` hook
 in provider; catch-up rendering reusing `prompt.ts` renderers.
- Affected: `src/session/manager.ts`, `src/vibe/index.ts`,
 `opencode-vibe-provider/src/sessions.ts`, `index.ts`, `prompt.ts`.
- Testing: fork-rewind fake-agent scenarios (prompt-edge cuts, repeated-text
 positional anchoring, post-compaction seed fallback), foreign catch-up units.

### R17 - Prestart spare - U5 C6 - Phase 3 (last)

- PVLPM: one warmed child per activation/location, adopted only same-directory
 (normalised; win32 case-insensitive), re-warmed behind adoption, same idle clock,
 never two trees (`sessions.ts:3336-3630`).
- Ours: cold spawn per first turn/resume.
- Approach: port `warm/adopt/displace` simplified to our registry; adopt only after
 handshake; callbacks dropped pre-adoption; dispose with plugin.
- Affected: `opencode-vibe-provider/src/sessions.ts`, `index.ts`.
- Testing: fake-agent spawn counting (adopt vs spawn, displacement, idle spare
 retirement, handshake-failure fallback).

### R18 - Diagnostics surfacing + cost footer - U5 C4 - Phase 1

- PVLPM: single `Notifier` -> stderr + bounded log file + RPC toasts
 (`notify.ts:63`, `log.ts:29-46`, `notices.ts`); cost from `usage_update.cost`
 else models.dev reconstruction, persisted `{usd,reading}`, TUI footer
 (`cost.ts:78,107`, `tui.ts:278-332`).
- Ours: provider silent apart from placeholder; no cost surface (delegate activity
 panel is separate and remains).
- Approach: provider `Notifier` (dedupe by level+message, bounded seen-set);
 log file in host log dir with rotation caps (reuse `src/logging` patterns);
 RPC notice/cost methods following delegate plugin's existing RPC shape
 (`opencode-plugin/src/rpc.ts`) rather than inventing a second channel if feasible.
- Affected: `opencode-vibe-provider/src/index.ts`, new `log.ts/notify.ts`,
 `sessions.ts` (bill/report), TUI slot in provider or delegate plugin.
- Testing: notifier dedupe/bounds units, log rotation units, cost advance/read rules.

## 6. Advantages of our implementation to preserve (non-negotiable)

1. **Layering.** `core`/`logging` import nothing higher; `state`/`permissions`/`acp`
  never import `tui`; nothing imports `cli`. Facade-only consumption by plugins
  (`opencode-acp-client/vibe`).
2. **Mandate.** No agent loop/tools/routing/history DB/plugin system in core; no
  Mistral SDK/API calls; no credential reads (`~/.vibe` only for the already-
  documented model-metadata exceptions in `limits.ts`); no network server
  (`listen()` forbidden); spawn by argv array with `shell:false`, no `exec*`.
  Enforced by ESLint + `npm run audit:mandate` - never weaken or add exemptions
  outside decoy fixtures with justification.
3. **Headless testability.** ACP layer UI-independent; fake-agent-first tests; temp
  dirs; cleanup/no-orphan assertions; logs via `src/logging`, never stdout.
4. **Standalone CLI/TUI + delegate tool + activity panel** (section 2.2) - PVLPM has none.
5. **Managed-config parsing** (`limits.ts:82,217`) beyond PVLPM's local-only scope.
6. **Node/npm portability** (no Bun/`bun:ffi` requirement).
7. **Ephemeral fallback + placeholder degradation** and poison-without-replay-proof
  safety until R11 lands.
8. **Bounded everything**: buffers, histories, stderr, logs, permission history.
  Every PVLPM port must state its bound (R11 rows, R15 parks/wakes, R18 log/notices).

## 7. Approaches and dependencies NOT to adopt

1. **Effect framework, Bun toolchain, `@opencode/client` wholesale.** Port concepts
  into plain async TS. (Exception: R14's service discovery needs an
  `@opencode/client`-equivalent - decide minimal surface in D3, prefer host APIs
  already exposed to plugins.)
2. **`bun:ffi` Job Objects.** Cannot run under Node-hosted plugins. Windows today:
  `taskkill /T` (tree kill, no kill-on-close). Document honestly; kill-on-close
  needs a native helper decision, not a port. Do not copy PVLPM's
  `containment:"taskkill"` opt-out framing blindly (ours is already default).
3. **Wholesale `sessions.ts` copy.** Incremental ports only (section 4 order).
4. **Auto-on host-tools bridge.** R15 ships off; default-on only via D4 after live
  verification of the four points PVLPM itself lists as unverified live.
5. **`_rewind/to` on version trust.** Gate fork on advertised capability; rewind
  failures fall through to seed.
6. **Credential-adjacent reads without amendment.** R12 only under D2's exact
  allowlist (`_identity/read`, `_account/read`; metadata only; never logged).
7. **Hand-written GUI bundle** (`gui-experimental.cjs` pattern). Use typed RPC+TUI.
8. **New dependencies generally.** Any addition needs the allowlist decision in
  `scripts/audit-mandate.mjs` and a `package-lock.json` commit. Current relevant
  deps: root `@agentclientprotocol/sdk ^2.9.1` (PVLPM `^2.12.0` - a separate,
  deliberate upgrade decision if R14/R16 need newer surface; record as D5).

## 8. Implementation tracking (update per recommendation, same commit as work)

Status vocabulary: Not Started / In Progress / Implemented / Verified / Deferred.
"Implemented" = code merged; "Verified" = tests + required live/manual checks done.

### R1 Finish-reason mapping - Status: Verified (Phase 0, uncommitted working tree at time of writing)
- Notes: Deliberate ends (end_turn/cancelled/refusal/max_turn_requests) map to stop; max_tokens to length; unknown stays other. Implemented exactly as specified.
- Files changed: opencode-vibe-provider/src/language-model.ts (toFinishReason).
- Tests: provider unit language-model.test.ts toFinishReason matrix (8/8 in file). Pass.
- Outstanding: none.

### R2 Title hook - Status: Verified (Phase 0, uncommitted working tree at time of writing)
- Notes: Provider-scoped title hook answers cached Vibe title (cleaned) or fallback first user line; answer claimed in registry. Later Vibe titles adopt via ctx.session.get/update only while the host still shows the plugin-owned title; a user rename clears the claim forever. Title adoption relies on Session.Info.title + update({sessionID,title}) verified in installed @opencode/client types (api.d.ts SessionUpdateInput).
- Files changed: opencode-vibe-provider/src/title.ts (new), sessions.ts (title cache/claim/observe + onVibeTitle dep), index.ts (title hook + adoption wiring + dispose).
- Tests: unit title.test.ts (clean/fallback matrix), sessions.test.ts title cache/claim/callback case, provider loading integration on real opencode serve (hook registers). Pass.
- Outstanding: live adoption against a real Vibe title was not exercised (no live prompt from automation, per discipline); covered by fake-agent + stub paths.

### R3 thought_level + first-write - Status: Verified (Phase 0, uncommitted working tree at time of writing)
- Notes: Prerequisite done (V1): ConfigOption.category preserved in core mapping (narrow field only; no raw _meta retained - decision: narrow fields, consistent with existing bounded mapping). thinkingOptionId() resolves by category with thinking fallback. Fresh children always write model (modelId starts empty) and write thinking on first configured level (thinking starts null); repeats skip. Thinking write errors now surface and refuse the turn before any prompt (was swallowed).
- Files changed: src/core/types.ts, src/session/manager.ts (mapConfigOptions), opencode-vibe-provider/src/prompt.ts (thinkingOptionId), sessions.ts, language-model.ts; tests/helpers/stub-agent.ts (category/id/fail knobs).
- Tests: root session.test.ts category case; provider sessions.test.ts category-resolution + rejection-surfaces cases; language-model thinking case. Pass.
- Outstanding: none for Phase 0. Verify/attest beyond facade confirm deferred (not in Phase 0 scope as worded).

### R4 fs/terminal opt-out - Status: Verified (Phase 0, uncommitted working tree at time of writing)
- Notes: Prerequisite done (V3): VibeCoreOptions.handlers passed to AcpClient. Provider persistent + ephemeral paths and delegate execute pass {fs:false, terminal:false}; CLI defaults unchanged. Wire note: the ACP SDK serialises fs with false flags even when nothing is offered, so "not offered" is asserted as read/write !== true (fake-agent log gained initialize clientCapabilities).
- Files changed: src/vibe/index.ts, opencode-vibe-provider/src/sessions.ts, language-model.ts, opencode-plugin/src/execute.ts, tests/fake-agent/fake-agent.mjs (log params for initialize).
- Tests: provider integration wire assertion (initialize capabilities), stub options assertions (provider + delegate execute.test.ts), root capability tests unchanged. Pass.
- Outstanding: none.

### R5 AGENTS dedup + identity note - Status: Verified (Phase 0, uncommitted working tree at time of writing)
- Notes: Prerequisite done (V2): validated WorkspaceTrust on SessionHandle from session/new + session/load _meta (unknown words dropped, trust never guessed). Strip is exact-content (BOM/CRLF tolerant), project file trusted-only, VIBE_HOME ungated, config-dir/parent/CLAUDE.md untouched. Identity note prepended via prompt HEADER on seed/ephemeral renders. Trust threaded through registry entries (incl. retired) and ephemeral handle.
- Files changed: src/session/types.ts, src/session/index.ts, src/session/manager.ts (workspaceTrustOf), src/vibe/index.ts (type export), opencode-vibe-provider/src/instructions.ts (new), prompt.ts, sessions.ts, language-model.ts, NOTICE.
- Tests: root session.test.ts trust cases (trusted kept, bogus dropped); provider instructions.test.ts matrix (trusted/untrusted/session/unknown, content mismatch, parent/config/CLAUDE kept, CRLF) + promptToTask seed case. Pass.
- Outstanding: dedup decisions depend on the delivering session/new|load answer; ephemeral calls use their fresh session answer. No live Vibe trust answer sampled (automation discipline).

### R6 Streaming parts - Status: Verified (Phase 1, uncommitted working tree at time of writing)
- Notes: TurnConverter (stream.ts, adapted from PVLPM convert/track) emits reasoning blocks, provider-executed tool-call/tool-result announce-once/settle-once requiring _meta.tool_name + rawInput, and plan->todowrite pairs with a per-turn random tag. doGenerate returns accumulated reasoning/tool content; doStream enqueues converter parts directly. Thought text is streamed as reasoning parts and still never enters prompts. Unsettled calls settle as errors at finishParts.
- Files changed: opencode-vibe-provider/src/stream.ts (new), language-model.ts, sessions.ts; tests/fake-agent/fake-agent.mjs (stream scenario now sends _meta.tool_name like real vibe-acp).
- Tests: unit stream.test.ts (5), language-model.test.ts R6 stream/content case, provider fake-agent integration stream assertions (edit + todowrite exactly once). Pass.
- Outstanding: none. Real Vibe tool updates were verified against the fake scenario, per automation discipline.

### R7 Usage occupancy - Status: Verified (Phase 1, uncommitted working tree at time of writing)
- Notes: UsageTracker (usage.ts, adapted from PVLPM convert.ts) carries a per-session cumulative baseline across turns and retirement; input is the final call's prompt (bracket accepted only when it reproduces used, else lowerBound used-minus-turn-output), output is a reset-safe delta, omitted cacheRead is known zero, cacheWrite unreported. Pre-delivery snapshots move only the baseline; post-finish snapshots advance it at settle. No-snapshot turns fall back to reply counters (documented compat deviation from PVLPM EMPTY).
- Files changed: opencode-vibe-provider/src/usage.ts (new), sessions.ts (tracker per entry, retired baseline), language-model.ts (ephemeral tracker, zero baseline).
- Tests: unit usage.test.ts (reader/carry/arithmetic/tracker bracket+baseline cases). Pass. Fake-agent stream scenario emits no usage_update, so bracket proof is unit-level.
- Outstanding: verify against real usage_update captures only via a manual warned live session (never automation).

### R8 Catalogue cache - Status: Verified (Phase 1, uncommitted working tree at time of writing)
- Notes: Cache decision (roadmap section 9 prerequisite): config-dir file vibe-agent-catalog.json, NOT ctx.storage (Phase 2 storage work stays separate). 6 h TTL, schema v1, keyed by configured binary or "path-default" plus cached runtime version floor-checked on hit; placeholder never cached. thinking_levels: core ConfigOptionChoice.thinkingLevels (bounded, non-strings dropped in mapping); discovery uses them without switching, switch fallback otherwise. Output limits: editor.get("mistral") in the provider transform, exact-id then unique-agreeing-alias claims (limits.ts outputLimitsFor), else 32000 default. Fingerprint deviation from PVLPM: key is the configured binary rather than a --version probe of the resolved default binary (TTL bounds staleness); recorded here deliberately.
- Files changed: src/core/types.ts, src/session/manager.ts (thinkingLevelsOf), opencode-vibe-provider/src/catalog-cache.ts (new), discovery.ts (cache + _meta levels + aliases + version), limits.ts (outputLimitsFor), publish.ts (output + thinkingDefault), index.ts (transform reads mistral).
- Tests: discovery.test.ts _meta-no-switch + cache hit/stale/key-miss cases; limits.test.ts output-limit claims + publish defaults; root session.test.ts thinkingLevels mapping (non-strings dropped). Pass.
- Outstanding: default-chain binary changes are bounded by TTL, not fingerprinted (see Notes).

### R9 Generation router - Status: Verified (Phase 1, uncommitted working tree at time of writing)
- Notes: Symbol.for global map (router.ts, adapted from PVLPM); model.request stamps x-vibe-agent-generation; language model resolves per request and refuses loudly ("Nothing was sent to Vibe") when the generation is gone, instead of falling back to stale deps. Cleanup retires before disposeAll.
- Files changed: opencode-vibe-provider/src/router.ts (new), index.ts, language-model.ts.
- Tests: unit router.test.ts (register/resolve/retire-same-object, routed call, stale refusal). Pass.
- Outstanding: none.

### R10 Config file - Status: Verified (Phase 1, uncommitted working tree at time of writing)
- Notes: vibe-agent.json in OpenCode config dir (OPENCODE_CONFIG_DIR else XDG ~/.config/opencode); closed schema, unknown/bad entries warned once and ignored, unreadable/malformed file warned and ignored whole, never throws. File wins for shared keys; containment/allowPayg/thinking/thinkingByModel/hostTools refused from plugin options with a warning naming the file. thinking/thinkingByModel now resolve the published default variant (unadvertised level -> strongest + warning; unknown model entries warned once). allowPayg/hostTools/containment decoded and reserved (no effect until Phases 2-3). Invalid binary now warns instead of silently dropping (behavior improvement over the old readOptions).
- Files changed: opencode-vibe-provider/src/settings.ts (new), index.ts (readOptions replaced by resolveOptions), instructions.ts (config-dir helper exported).
- Tests: unit settings.test.ts (missing/malformed/unknown/per-key/thinkingByModel-whole/file-only/binary cases). Pass. Provider loading integration still passes (default missing file path).
- Outstanding: key list finalized for Phase 1; Phase 2/3 keys reserved as above.

### R11 Persistence/inflight/replay - Status: Verified (Phase 2, uncommitted working tree at time of writing)
- Notes: Integrated with R13 (schema frozen WITH image refs, v1). Decision: config-dir file store (vibe-agent-sessions.json via store.ts FileSessionStore, atomic tmp+rename, capped 50 rows), NOT ctx.storage - the host Effect storage shape is unverified from the promise plugin ctx; recorded deviation, adapter interface (SessionStore) allows a later swap. Row = ids/counts/hashes/refs/baseline/spend/titles/inflight/stale only, never message text; behind-checkpoint texts stay memory-only (restart re-seeds). Inflight written pre-dispatch (persist failure = refuse, nothing sent); acceptance modeled by settle; pre-admission (-32600/-32601/-32602 + stale + allowance) unmarks; stale-turn cancels once and resends identical blocks at 250ms-4s backoff with recovering-update drop; other post-dispatch failures keep the marker, retire the child, and the next turn confirms against session/load replay (count + tail match) or refuses stale forever (positive-only). Restart resume proven by two-registry test; proven-recovery and unproven-refusal tests included.
- Files changed: opencode-vibe-provider/src/store.ts (new), sessions.ts (rewrite: rows/inflight/recovery/confirm/persist), index.ts (FileSessionStore wiring), tests/helpers/stub-agent.ts (failure modes + replay + promptBlocks).
- Tests: unit persistence.test.ts (restart resume, replay-proven recovery, unproven refusal), sessions.test.ts stale-resend/pre-admission/unverified cases. Pass.
- Outstanding: behind texts not persisted by design; ctx.storage migration is a possible future adapter swap, not scheduled.

### R12 Billing gate - Status: Verified (Phase 2, uncommitted working tree at time of writing). D2 RESOLVED by explicit user approved design.
- Notes: Mandate amended in AGENTS.md (sole exception clause) and scripts/audit-mandate.mjs (scan dirs extended to both plugin src trees; _identity/read, _account/read, paygEnabled, usagePercentage literals permitted ONLY in opencode-vibe-provider/src/billing.ts - verified catching a deliberate index.ts placement, then clean at 153 files). Gate: identity+account read before first prompt and after model change; fail-closed branches per PVLPM decideAllowance; derived Balance held in memory only (never logged/persisted/forwarded - raw answers are consumed and dropped in billing.ts). allowPayg: settings-file only, DEFAULT FALSE per approved design (deviation from PVLPM account-follow, recorded): at >=100% unset/false refuses pre-dispatch (reset-day passed => one re-read first), true runs and notices once per period via followAccount. -31001-style allowance sentence treated as pre-admission (unmark) and translated to dashboard/reset guidance (user-visible outcome matches PVLPM; marker semantics differ intentionally because the refusal precedes execution).
- Files changed: opencode-vibe-provider/src/billing.ts (new), sessions.ts (allowanceGate/followAccount/translation), index.ts (accountReaders wiring, allowPayg), AGENTS.md, scripts/audit-mandate.mjs, docs/vibe-provider.md.
- Tests: unit billing.test.ts (decideAllowance branches incl. password-free shape, gate refuse-before-prompt, PAYG notice-once). Audit clean. Pass.
- Outstanding: live account shapes sampled only from PVLPM-documented fields; no live reads run (automation never sends prompts, and account reads ride live sessions).

### R13 Images - Status: Verified (Phase 2, uncommitted working tree at time of writing)
- Notes: Canonical fingerprint = SHA-256 over {text, [[content-sha256, mediaType, decodedBytes]...]} in prompt order (prompt.ts fingerprintOf); lineage now compares fingerprints, so image swaps diverge. Facade: PromptBlock (text|image) through SessionManager.promptContent/runTask (string path unchanged for delegate/CLI). Forwarding gates: runtime promptCapabilities.image AND catalogue vision !== false AND attachment store wired; accepted types png/jpeg/gif/webp, canonical Base64 or bytes, <=10 MiB decoded each, <=8 forwarded per prompt (store.put fail-closed; get() rehash+size verify, missing/corrupt refuses the turn - tested). Payloads content-addressed in vibe-agent-attachments/ (0600 files, 0700 dir), refs-only in rows, swept when unreferenced (load/dispose/evict; 256 MiB soft cap sweeps before put). Seed forwards all visible accepted images up to cap; incremental forwards the delivered slice's. Unsupported image types render "[attachment: type, not sent: unsupported type]".
- Files changed: src/session/types.ts + manager.ts (promptContent), src/vibe/index.ts (runTask union), opencode-vibe-provider/src/attachments.ts (new), prompt.ts (extract/fingerprint/labels), sessions.ts (delivery blocks), language-model.ts (ephemeral blocks).
- Tests: unit attachments.test.ts (store/verify/corrupt/sweep/decode limits), persistence.test.ts image forward + swap-reseed + corruption refusal, prompt fingerprint sensitivity via extract paths. Pass.
- Outstanding: images on behind-checkpoint (swallowed) deliveries are text-only (documented); ephemeral store is a second AttachmentStore instance on the same dir (stateless, safe).

### R14 Elicitation - Status: Verified with capability gating (Phase 2, uncommitted working tree at time of writing). D3 RESOLVED by reusing the host ctx surface (no new dependency).
- Notes: Design deviation recorded: instead of PVLPM's discovered-HTTP-service pid proof, the surface is the host's own ctx.session.form domain obtained in-process by the plugin entry - same-process is inherent, so no @opencode/client dependency was added (audit allowlist unchanged). Capability advertised ONLY when ctx.session.form.create/get/cancel exist; otherwise no handler is passed and provider behaves exactly as before. Mapping (elicitation.ts, adapted): strict schema validation, password-format refusal (structural only), URL mode refused, question vs mcp-elicitation kind by field types, labels never raw keys. Wait (forms.ts): event wake (form.replied/form.cancelled subscription) + bounded re-reads, 30-min default bound (injectable), abort/timeout cancels the form, gone form declines, missing required/empty-selection declines. Facade fallback: AcpClient retries initialize once WITHOUT elicitation if the runtime refuses the handshake over it (core client.ts). Covered at unit/fake level; subscribe payload shapes are parsed defensively (ids/state), and the poll re-read settles the wait even if events never arrive.
- Files changed: opencode-vibe-provider/src/elicitation.ts (new), forms.ts (new), sessions.ts (handler wiring per entry), language-model.ts (ephemeral handler), index.ts (formSurfaceOf), src/acp/client.ts (initialize retry).
- Tests: unit elicitation.test.ts (mapping matrix incl. password/token-label, answerOf, fake-surface accept/abort/timeout/decline). Pass. No live form was rendered (automation discipline).
- Outstanding: live dock rendering unverified; if a host build's form domain shape differs, surfaceOf returns undefined and elicitation stays off (fail-safe).

### R15 Host-tools bridge - Status: Verified with capability gating (Phase 3, uncommitted working tree at time of writing). Default remains OFF (D4).
- Notes: Staged (a)-(d) all landed, off by default: (a) facade mcpServers plumbing (SessionManager new/load/fork, VibeAgent.createSession/fork). (b) bridge.ts + bridge.mjs (adapted MIT): per-generation unix-socket/named-pipe endpoint, random name, HMAC-SHA256 session token in env only (timingSafeEqual verify, wrong-token sockets destroyed pre-bind), tools/list hold-then-empty, parks as MCP results never JSON-RPC errors, stale-endpoint sweep (shape+30min age+probe, cap 200). Descriptor command from VIBE_AGENT_BRIDGE_BINARY or "node"; script copied to dist by scripts/copy-bridge.mjs in the build. Mandate exception (narrow, audited): node:net/listen allowed ONLY in bridge.ts/bridge.mjs (+ bridge unit test) in eslint.config.mjs bridgeRules and audit-mandate BRIDGE_FILES; AGENTS.md amended. (c) Parks: advertised = host function tools minus NATIVE_TOOL_NAMES minus invalid schemas, allowlist from file-only hostTools setting (absent/null/empty = off, Phase 3 default); todowrite/skill/question/subagent steers appended; question dropped only in auto mode when elicitation wired (auto unreachable from settings in Phase 3 - list-only, recorded). One park per turn; second/unadvertised/non-streaming calls refused isError; stream ends parked:true -> finishReason tool-calls; continuation detected by last tool message park id, replies bridge, resumes detached ACP turn on the new stream, steered user message follows in-call. permission.asked rejection via ctx.permission.reply when the host exposes it + park fail with policy-fix text (defensive parse; absent reply API degrades to Vibe's own MCP bound failing the park). (d) Wakes: inbox.enqueued synthetic -> pendingWakes (persisted), cancelled -> withdrawn, context hook intersects pending with request message ids and publishes options.wakes; language model reads providerOptions wakes; committed ids persisted and replays refused. Steer: delivery steer cancels live accepted turn (recorded pre-acceptance, fires on first acceptance), never while parked or for the turn's own message.
- Files changed: opencode-vibe-provider/src/bridge.ts (new), bridge.mjs (new, adapted), scripts/copy-bridge.mjs (new), package.json (build copy step), sessions.ts (parks/continuation/wakes/steer/context), language-model.ts (toolSpecs/wakesOf/parked mapping), index.ts (bridge lifecycle, context hook, merged host-event loop), src/session/{manager,types}.ts + src/vibe/index.ts (mcpServers/fork plumbing), eslint.config.mjs, scripts/audit-mandate.mjs, AGENTS.md.
- Tests: unit bridge.test.ts (endpoint bounds, wrong-token refusal, hello/call/reply wire, bind-failure disable), host-tools.test.ts (advertising filters, park->continue with native result, one-per-turn refusal, non-streaming refusal, steer cancel, wake intersect+replay refusal), PLUS fake-agent wire e2e (provider-fake-agent.test.ts): the fake agent spawns the real dist bridge.mjs, lists advertised tools, calls subagent mid-turn; stream parks with finishReason tool-calls; continuation resolves it and the reply text reaches the agent. Pass.
- Outstanding: D4 live verification COMPLETED 2026-12-12 in an isolated live instance (docs/qa/phase3-d4-live-verification.md): all four checks PASS on runtime evidence; default still OFF pending the owner's default-on decision. Live-found fixes landed with it: billing readers now pass {sessionId} (whoami rejection), toolSpecs reads the AI SDK v3 tools ARRAY, sendAdvertisedTools no longer sends an empty list during session/new, revert event names corrected to session.revert.*, wake commit on session.inbox.delivered.

### R16 Fork/rewind + catch-up - Status: Verified (Phase 3, uncommitted working tree at time of writing)
- Notes: Rows gained journal[]{id?,covers}, foreign[], pendingForkCut/pendingRevertCut (additive v1 fields). Journal appended per accepted prompt (seed covers all, incremental covers the delta); ids filled positionally from session/load replay user_message_chunk messageIds (captureReplay). Facade: SessionManager.fork (capability-gated session.fork, derived from raw capabilities since the pinned SDK lacks the unstable typing; literal method wire) and rewindTo (Vibe _rewind/to extension, restoreFiles:false always). Host events (session.forked, revert.staged) anchor via context-hook snapshots: cut = user messages before the boundary id, journal entry by positional covers. Fork: ensure ids (retire+load refresh replay), agent.fork at that journal id, best-effort parent close, trim fingerprints/images/journal/messages. Revert: rewindTo same edge + trim. Unmappable/failed branches set forkFallback -> next turn seeded restart with a visible stream notice (TurnConverter.announceNotice). Foreign catch-up: snapshot assistant ids with providerID != vibe-agent not yet recorded -> prompt slice after the last delivered user message rendered (renderPromptSlice) ahead of the new units, ids recorded on success. Post-compaction forks seed (journal ends at checkpoint, per PVLPM) via unplaced/divergence paths.
- Files changed: src/core/capabilities.ts (session.fork feature), src/acp/client.ts (derive fork), src/session/manager.ts (fork/rewindTo), src/vibe/index.ts (facade passthroughs), opencode-vibe-provider/src/store.ts (row fields), sessions.ts (journal/capture/applyFork/applyRevert/catchUpText/ensureJournalIds), prompt.ts (renderPromptSlice), stream.ts (announceNotice), index.ts (branch event wiring).
- Tests: unit fork-rewind.test.ts (fork trim+continue, rewind trim+redeliver, unmappable fallback seed, foreign catch-up without reseed), PLUS fake-agent wire e2e: journal-persisting fake (FAKE_AGENT_STATE_DIR) survives the retire+reopen refresh, session/fork fires with journal-0, continuation delivers only the trimmed tail. Pass. _rewind/to remains stub-level (fake has no rewind scenario).
- Outstanding: _rewind/to wire scenario not added (stub proves registry logic; facade pass-through typechecked). Edge semantics simplified: boundary cut counts user messages before the boundary id for both fork and revert (PVLPM distinguishes through/before for assistant boundaries; ours approximates, falling back to seed when unmappable).

### R17 Prestart spare - Status: Verified (Phase 3, uncommitted working tree at time of writing)
- Notes: Simplified warm/adopt/displace: warmSpare spawns one facade agent for a directory with holder-indirection callbacks (events/permissions dropped pre-adoption); openEntry adopts on normalised same-cwd (win32 case-insensitive), rewires the holder to the entry, and warms the next spare behind adoption; fresh spawns followSpare (mismatched spare disposed, then warm for the spawn cwd; failed warms retry at next spawn, never loop). Same idle clock as sessions (idleTimeoutMinutes); disposeAll awaits any in-flight warm then disposes the spare (leak found+fixed via integration orphan check). Index warms once after successful discovery for the server cwd. deps.prestart:false disables (tests). Spare handshake is the facade createVibeAgent initialize; a spare whose handshake failed never exists (creation rejects, caught).
- Files changed: opencode-vibe-provider/src/sessions.ts (spare lifecycle + adoption in openEntry), index.ts (post-discovery warm).
- Tests: unit fork-rewind.test.ts spare adoption (warm -> adopt -> replacement warming, single prompt); integration orphan check after disposeAll. Pass.
- Outstanding: spare callbacks are dropped pre-adoption (titles/usage of a spare replays nothing - it has no session yet, matching PVLPM); cold-start benefit unmeasured live.

### R18 Diagnostics/cost - Status: Verified with one deferral (Phase 1, uncommitted working tree at time of writing)
- Notes: Notifier (notify.ts) dedupes by level+message (bounded 256), writes stderr first then a bounded log file opencode-vibe-provider.log in the host log dir (1 MiB rotate to single .1 backup, 2 MiB ceiling drop with one note, disabled-after-failure with one note), and feeds an RPC sink. RPC (rpc.ts): rpc.opencode-vibe-provider with pending (bounded 50 replay), cost(sessionID), notice/cost events; registration failure costs the channel only. Cost (cost.ts): usage_update.cost wins, else reconstruction at host mistral prices read in the transform (editor.get("mistral"), first cost entry, exact ids only); advance() meter-reset semantics; -vibe-free reports 0; spend carried in registry memory + retired tombstones (durable persistence is Phase 2 R11). DEFERRED: the TUI cost footer surface (no provider TUI entry exists; cost is available via RPC cost/pending for a future slot consumer) and spend reconstruction when the host exposes no mistral record (reports nothing, as designed).
- Files changed: opencode-vibe-provider/src/notify.ts (new), cost.ts (new), rpc.ts (new), sessions.ts (bill/costFor/getPrice/onCost), index.ts (notifier creation, settings warnings routed through it, RPC registration/disposal, prices from transform).
- Tests: unit notify.test.ts (dedupe/bounded replay/sink/never-throws + RPC handlers), cost.test.ts (strict USD, reconstruction, advance/reset, price reading, free models). Pass.
- Outstanding: TUI footer deferred (above); durable spend rows move with R11.## 9. Phase completion criteria

Repo gates for every phase (from `AGENTS.md`): `npm run build`, `typecheck`,
`lint`, `unit`, `integration`, `audit:mandate` green; plugin-package equivalents
for touched packages (`cd opencode-plugin|opencode-vibe-provider && npm test` +
build/typecheck); `package-lock.json` committed if deps change; docs updated
(`docs/architecture.md`, `docs/vibe-provider.md`, compatibility doc for protocol
changes) in the implementing commit.

- **Phase 0 done when:** R1-R5 Implemented+Verified; fake-agent wire tests prove
 capability opt-out (R4) and dedup matrix (R5); no regression (323+ unit / 48
 integration root baseline, provider suite green).
- **Phase 1 done when:** R6-R10, R18 Verified; usage units cover reset/absent/
 bracket-mismatch; reload routing test (R9) green; settings security-split tests green.
- **Phase 2 done when:** R11 wire proof (marker-before-prompt, replay recovery, no
 double-send after restart) green; R13 image gates green; R12 (if D2 approved)
 refusal-branch units green; R14 pid-mismatch + handshake-retry green.
- **Phase 3 done when:** R15 park->continue->wake fake-agent e2e green and the four
 live-verification points pass in a manual warned session (default-on decision
 recorded in section 10); R16 fork/rewind/catch-up scenarios green; R17 spawn-count tests
 green or formally Deferred with rationale.

**Phase 0 completion record (2026-12-11):** R1-R5 Implemented + Verified in the
working tree (uncommitted at the time of writing, per task instruction; commit
follows as its own Phase 0 commit with this file). Root gates: build, typecheck,
lint, audit:mandate clean; root unit 333 tests and integration 49 tests pass
(baselines 323/48 - new Phase 0 cases added); provider full suite 63 tests pass
(11 files; baseline 48) including fake-agent integration with the R4 wire
assertion and real-server loading; delegate plugin full suite 365 tests pass
(29 files). No live model
prompt was sent by automation. Known honest limits: R2 adoption and R5 trust
answers are proven against fake/stub agents, not sampled from a live Vibe session;
the ACP SDK serialises fs with false flags when unadvertised, so R4 asserts
capability truth rather than key absence.

**Phase 1 prerequisites (entry conditions):** (1) Phase 0 committed. (2) R7 needs
real `usage_update` counter shapes - capture from fake-agent scenarios first; if
real captures are wanted they require a manual, warned live session (never from
automation). (3) R8 needs `_meta.thinking_levels` on model choices - core
`ConfigOptionChoice` has no `_meta` yet (same narrow-extension pattern as R3's
category: add bounded fields, do not retain raw meta); storage adapter from R11 is
Phase 2, so R8 caching uses the config-dir file or an interim storage shim -
decide in R8 PR. (4) R6 needs the facade activity/reducer mapping for
thought/tool/plan in provider-consumable form (`src/vibe/activity.ts` exists;
provider `onEvent` is raw - choose mapping reuse vs raw parse in R6 PR).
(5) R10 key list must include future Phase 2/3 keys reserved (`allowPayg`,
`thinking`, `thinkingByModel`, `hostTools`) or be extended then - decide in R10 PR.
(6) R9 router is independent and may land first in Phase 1. D2/D3 (section 10)
remain open but do not block Phase 1 (R12/R14 are Phase 2).

**Phase 1 completion record (2026-12-11):** R6, R7, R8, R9, R10 Verified; R18
Verified with the TUI cost-footer surface deferred (RPC cost/pending shipped).
Gates: root build/typecheck/lint/audit clean; root unit 333, root integration 49;
provider suite 94 unit + 5 integration (incl. real-server loading); delegate
suite 365. New code: stream.ts (TurnConverter), usage.ts (UsageTracker),
router.ts (generation routing), settings.ts (vibe-agent.json security split),
catalog-cache.ts (6 h file cache), cost.ts + notify.ts + rpc.ts (spend,
bounded log/notices, diagnostics RPC), core thinkingLevels mapping. No live
model prompt sent by automation. Working tree uncommitted at time of writing.

**Phase 2 prerequisites (entry conditions):** (1) Phase 1 committed. (2) R11 is
the keystone: host-storage adapter over `ctx.storage` (API verified present,
section 11 V4) with an injectable fake for tests; durable rows must include
R13's image-hash lineage decision BEFORE the row schema freezes - decide R13
scope first or version the row (`v` field from day one). (3) R12 remains blocked
on D2 (mandate amendment for `_identity/read`/`_account/read`) - do not start
R12 without it; R14 (elicitation) needs D3's service-discovery decision.
(4) R10 already reserves `allowPayg`/`hostTools`/`containment` keys. (5) Spend
and usage baselines currently live in registry memory + retired tombstones;
R11 rows should absorb them (spend `{usd,reading}`, usage baseline counts).

**Phase 2 completion record (2026-12-11):** R11+R13 integrated (durable rows +
canonical fingerprints + content-addressed attachments + inflight/replay/stale
recovery), R12 billing gate with D2 mandate amendment + audit enforcement, R14
elicitation via host ctx.session.form with D3 resolved without new deps - all
Verified at unit/fake-agent level (see section 8 per item). Gates: root
build/typecheck/lint/audit clean (audit now scans 153 files incl. both plugin
src trees); root unit 333 + integration 49; provider 124 tests (21 files,
incl. real-server loading); delegate suite 365. Recorded deviations: file-backed
session store instead of ctx.storage (unverified Effect shape from promise
ctx; SessionStore adapter allows later swap); R12 allowance refusal treated as
pre-admission; R14 surface via plugin ctx instead of discovered HTTP service.
No live model prompt, live account read, or live form render was performed
(automation discipline). Working tree uncommitted at time of writing.

**Phase 3 prerequisites (entry conditions):** (1) Phase 2 committed. (2) R15
host-tools bridge ships `hostTools:false` default (D4): facade mcpServers
plumbing exists only as hardcoded [] today (manager.ts new/load) - that is the
first R15 step; bridge endpoint/token/park protocol follows; the four
live-verification points in D4 must pass in a manual warned session before any
default-on discussion. (3) R16 depends on R11 journal entries - Phase 2 rows
carry messages count but NOT per-entry journal covers; R16 must add covers
(schema v2) plus facade fork/rewind and the context-hook anchor. (4) R17 spare
last, after R15/R16 fencing is stable. (5) Settings already reserve
`hostTools` (file-only) - R15 consumes it.

**Phase 3 completion record (2026-12-11):** R15 Verified with capability gating
(OFF by default, D4 stands), R16 Verified, R17 Verified. Gates: root
build/typecheck/lint/audit clean (audit scans 155 files incl. the two bridge
files under the scoped local-IPC exception); root unit 333 + integration 49;
provider 142 tests (incl. fake-agent bridge park/continue and fork wire e2e, real-server loading); delegate 365.
Recorded deviations/simplifications: fork/revert boundary cut counts user
messages before the boundary for both ops (PVLPM distinguishes through/before
for assistant boundaries; unmappable falls back to seed); continuation-request
steered messages deliver as an in-call follow-up prompt (usage from the final
dispatch); permission.asked rejection is defensive (absent reply API degrades
to Vibe's MCP bound); settings hostTools is list-only in Phase 3 ("auto" mode
exists in code but is unreachable from config until D4 flips - deliberately).
Fake-agent wire e2e covers park->continue and fork. D4 live
verification completed 2026-12-12 in an isolated interactive instance
(docs/qa/phase3-d4-live-verification.md): park/continuation PASS,
wake exactly-once PASS, inbox/message-id PASS by direct same-run
comparison (committed wake id == DB carrying message id
msg_267b1e61400103X6LaPXz25gpi), permission-ask PASS (~24ms park
rejection, no 60s hang). Live bugs found+fixed: whoami sessionId,
toolSpecs array shape, empty-tools-at-hello, revert event names.
Recorded open finding at the time: published strongest thinking default
'max' unconfirmable on deepseek-4.1 (Vibe effective 'high') - FIXED
same day by a discovery confirmability probe (fresh session per model;
clamped levels unpublished; confirmed level is the default) and
live-reverified with no variant pin (turn completes, cache shows
deepseek confirmedThinking=high, max excluded). Probe cost: +1 spawn
per model per uncached discovery. Default-on remains the owner's
call (D4).

**Phase 3 sign-off (2026-12-12):** R15 Verified (bridge auth/park/continue,
permission-ask rejection, wakes with direct ID comparison - all live-proven;
OFF by default per D4), R16 Verified (fork wire-proven, rewind stub-proven,
catch-up unit-proven), R17 Verified (adoption + cleanup, orphan checks).
Thinking-clamp fix live-reverified; all-levels probing evaluated and rejected
(D7) with the intermediate-level limitation recorded. Final gates: root
333+49, provider 142, delegate 365, lint/typecheck/audit clean. No remaining
Phase 3 criteria open; post-roadmap candidates stand as listed in section 9. Working tree uncommitted at time of writing.

**Post-roadmap state:** R1-R18 are now all implemented at their recorded
statuses (R18's TUI cost footer remains the one deferred surface; R15 default
remains OFF). There is no Phase 4 in this roadmap. Further work candidates,
in rough order: live-verify D4 points then reconsider R15 default;
fake-agent fork/rewind wire scenarios; ctx.storage migration of the session
store; R18 TUI cost footer.

**F9 model-selection confirmation (2026-12-12, resolved):** live sessions
failed switching to deepseek-4.1 with a stale model snapshot
(value 'mistral-large-4') - vibe-acp's model snapshot can lag one
write on later switches in a session. Core manager now re-issues the
identical model write once and requires confirmation (fail-closed
preserved; thinking unchanged); fake stale/never-switch scenarios +
root/provider regression tests; live-reverified both switch
directions in one long-lived isolated session. See the F9 section of
docs/qa/final-qa-report.md. **Correction (same day, F10):** the lag
explanation was wrong - the proven cause is a named Vibe agent pinning
`active_model` (project `.vibe/config.toml` `default_agent`), which
overrides every model snapshot in the session. Provider, discovery and
delegate now reset a pinned `agent` selection to `default` (confirmed
write) before model selection; the core re-issue is retained as
defense-in-depth. Fake `agent-pinned` wire scenario + unit/wire/order
tests; live-verified on Windows (Bun + vibe-acp.exe, pinned-agent
project cwd, DeepSeek and Mistral turns complete). A running server
must restart to load the fix. **F11 (same day):** thinking snapshots
proved stale-by-construction (writes persist per-model; snapshot always
shows the catalog default), so thought_level confirmation is now
write-ack plus advertised-choice validation and discovery publishes all
advertised levels, probing only the default (D8 revised; cache v2);
live-verified on Windows with xhigh/low selections. See the F11 section
of docs/qa/final-qa-report.md.

**Removal (2026-12-12, R19):** the standalone Ink TUI (`src/tui/`,
`src/cli/app-root.tsx`, `src/app.ts`, config `tuiMode`), the entire
`opencode-plugin/` delegate package (`delegate_to_mistral_vibe` tool, RPC,
Live Activity panel, its tests/scripts/docs), and the facade activity layer
(`src/vibe/activity.ts`, `onActivity`/`invocationId`) were removed.
Retained: shared ACP core + `createVibeAgent` facade, diagnostic CLI
(`--check`/`--help`/`--version`; interactive invocation is now a usage
error), `opencode-vibe-provider` including the R15 host-tools bridge, and
the security mandates. Root tests were re-pointed from `composeApp` to the
facade; the provider's real-server loading helper moved from the deleted
package into `opencode-vibe-provider/tests/helpers/`. Historical QA
evidence under `docs/qa/` is preserved unchanged. Decision D9.

**Final QA audit (2026-12-12, docs/qa/final-qa-report.md):** independent
re-verification found no Critical issues and two High interaction defects
the phase suites did not cover: (F1) prestart-spare adoption silently
disables elicitation (spare created without the handler; capability
negotiated at initialize) - R14 is off on the default path until fixed;
(F2) idle retirement has no in-flight guard, so a turn longer than the
remaining idle window (15 min default) can be disposed mid-turn. Also
recorded: multi-process store/sweep clobbering (F3), ephemeral-path
billing-gate absence (F7), root pack lacking a `files` whitelist
(F6). Release assessment in the QA report: conditional GO, fix F1/F2
first. These findings supersede the R14/R17 "Verified" shorthand where
they intersect (R14 capability gating is correct; the spare path
bypasses it).

**Remediation (2026-12-12, same day):** F1 fixed (spare created with
holder-dispatched elicitation; adoption rewires it - regression test
proves capability + answer on the adopted child). F2 fixed
(turn-in-flight guard + timer cleared at dispatch; long-turn test).
F6 fixed (root `files` whitelist; 271-file tarball, install-from-
tarball verified). F3 merge-on-save with tombstones + disk-aware
sweep; F4 name/field permission mapping in both bridges (`rawInput`
plumbed through the core summary); F5 fake `_rewind/to` wire e2e;
F7 ephemeral billing gate (shared helpers); F8 park-abandonment
tests. Final gates: root 333+49, provider 153, delegate 365 (+2
skipped; loading-activity green on isolated re-run), lint/audit
clean. Revised assessment in docs/qa/final-qa-report.md: GO on
Linux/WSL; remaining limitations are the documented D7 intermediate-
thinking assumption, stub-level rewind live proof, multi-process
race window, and unhosted Windows/macOS paths.

Per-item "Verified" additionally requires: tracking entry (section 8) completed in the
implementing commit; no live model prompt sent by automation at any point.

## 10. Decision log (architectural and security)

- **D1 - Incremental ports, no rewrite.** Adopt PVLPM behaviours into our
 `sessions.ts`/facade in section 4 order. (Review conclusion; rationale section 5 intro, section 7.3.)
- **D2 - Billing-gate mandate (RESOLVED Phase 2, approved design).** Amended:
 AGENTS.md sole-exception clause + audit-mandate allowlist restricting
 `_identity/read`/`_account/read` and budget literals to
 `opencode-vibe-provider/src/billing.ts` (scan extended to both plugin src
 trees). Defaults: `allowPayg` false (file-only), fail closed, raw answers
 never logged/persisted/forwarded.
- **D3 - Service-discovery dependency for R14 (RESOLVED Phase 2).** No new
 dependency: the surface is the host's own `ctx.session.form` domain
 (in-process, so same-host proof is inherent). Capability advertised only
 when that domain exists; absent domain = feature off, provider unaffected.
- **D4 - Host-tools default (VERIFIED 2026-12-12; DECISION: keep OFF by default).** All four live points pass in an isolated instance (docs/qa/phase3-d4-live-verification.md). Users enable individual tools explicitly via the file-only `hostTools` allowlist in vibe-agent.json; flipping the shipped default remains a product decision, not a verification gap.
- **D7 - Thinking-level verification scope (DECIDED Phase 3 closeout).** Only the strongest advertised level per model is probe-verified at discovery (fresh session per model; clamped levels unpublished). Verifying EVERY level was evaluated and rejected: up to ~30 extra spawns per uncached discovery and repeated writes to Vibe's shared user config (model/thinking defaults) as side effects, for a failure mode not observed (only strongest-level clamps seen live: max->high). Remaining limitation: intermediate levels (e.g. xhigh on deepseek-4.1) are assumed confirmable; an explicit selection of a clamped level still fails closed at turn time. Revisit only on observed intermediate clamps.
- **D8 - Thinking confirmation stays fail-closed (DECIDED Phase 3 closeout; REVISED by F11, 2026-12-12).** The facade confirm (Phase 0 R3) is preserved: an explicitly selected level that Vibe does not confirm refuses the turn before any prompt. Probing only improves the PUBLISHED default; it never silently downgrades an explicit user selection. **F11 revision:** live Windows probes proved the thought_level snapshot is stale by construction - thinking writes persist per-model to shared config (the value generation runs at) while the snapshot always shows the model's catalog default, so snapshot-equality confirmation measured a display artifact, not a clamp, and made every non-default variant unusable (`xhigh` on deepseek-4.1). Confirmation for `thought_level` is now the write acknowledgement plus advertised-choice validation (a missing option or a rejected write still fails closed); model and other options keep exact snapshot equality. Discovery publishes all advertised levels unfiltered and probes only the default level; catalogue cache bumped to v2. D7's revisit trigger (an observed intermediate-level failure) is what fired this revision.
- **D9 - Remove Ink TUI and delegate plugin (DECIDED 2026-12-12).** The
  project is now exactly three things: shared ACP core/facade, headless
  diagnostic CLI, and `opencode-vibe-provider`. The delegate tool's only
  consumers were the TUI shell and the OpenCode tool; the provider never
  depended on either (its host-tools bridge is independent). The facade
  activity stream existed solely for the delegate panel/TUI and was
  removed with them (`onActivity`/`invocationId` gone); provider RPC/log
  surfaces use their own paths and are unaffected. Reintroducing a
  terminal UI or a delegate tool requires a new explicit decision.
- **D5 - ACP SDK version (OPEN).** Root pins `^2.9.1`; PVLPM uses `^2.12.0`.
 Upgrade only if R14/R16 need newer surface; separate PR with compat-doc update.
- **D6 - Windows containment honesty.** Ours = `taskkill /T` default (no
 kill-on-close). PVLPM-style proof-or-refuse needs native helper; not scheduled.
 Document current behaviour in `docs/vibe-provider.md` trust-boundary section.

## 11. Verified corrections to the original review (checked 2026-12-11)

These distinguish repository-verified fact from the original review's claims.
Line numbers below were confirmed by direct read/grep at `a5ce06a`.

- **V1 (affects R3, R8):** our `ConfigOption` has NO `category`, and
 `ConfigOptionChoice` has NO `_meta`/`thinking_levels`.
 `src/core/types.ts:97-109`. `mapConfigOptions` (`src/session/manager.ts`) drops
 both. R3/R8 therefore require a core-type + mapping extension first - the review
 understated this prerequisite.
- **V2 (affects R5):** `SessionHandle` (`src/session/types.ts:21-30`) has no `_meta`
 and no `workspaceTrust`; `newSession` mapping (`manager.ts:181-182`) drops it.
 Trust-gated dedup requires extending handle plumbing.
- **V3 (affects R4, R14):** facade cannot inject client handlers today.
 `createVibeAgent` constructs `AcpClient` at `src/vibe/index.ts:397-403` with no
 `handlers` key (grep for `handlers` in that file: only a comment at `:510`),
 although `AcpClient` itself supports `handlers.fs/terminal===false`
 (`src/acp/client.ts:101-116,333-352`) and `elicitationCreate` (`:104,425-436`).
- **V4 (affects R11, R8):** host storage exists in installed plugin types - 
 `opencode-vibe-provider/node_modules/@opencode/plugin/dist/effect/plugin.d.ts:59`
 (`storage: StorageDomain`) - but neither plugin uses `ctx.storage` yet (grep
 empty in both `src/` trees). R11 needs a new storage adapter + test fixture.
- **V5 (line correction):** `session/load` hardcodes `mcpServers: []` at
 `src/session/manager.ts:418` (review said `:421`); `session/new` at `:166`
 (review correct).
- **V6 (confirmed):** `toFinishReason` (`language-model.ts:278`), `toUsage` (`:292`),
 thinking swallow (`language-model.ts:244-253`, `sessions.ts:298-305`, mirror
 unconditional hash set `sessions.ts:308-310`), poison (`sessions.ts:355-359`),
 `planDelivery` divergence reseed (`sessions.ts:169-185`), text-only prompt
 (`manager.ts:327`), provider `readOptions` silent binary drop (`index.ts:244-246`),
 discovery per-alias `setModel` (`discovery.ts:117-132`), output default
 (`publish.ts:123`). All as the review stated.
- **V7 (confirmed):** file inventory and LOC at verification time - provider:
 `sessions.ts` 499, `language-model.ts` 339, `index.ts` 299, `limits.ts` 287,
 `discovery.ts` 174, `prompt.ts` 147, `publish.ts` 133, `compaction.ts` 120,
 `permission-bridge.ts` 100; core: `src/session/manager.ts` 806,
 `src/acp/client.ts` 722, `src/vibe/index.ts` 515, `src/vibe/activity.ts` 985.
 No `docs/implementation-roadmap.md` existed before this roadmap (docs/ listing
 verified); HEAD `a5ce06a`, working tree clean at verification.
- **V8 (scope note):** PVLPM claims in section section 2-3 trace to commit `52f4a7c` files
 enumerated in the review (`sessions.ts` 5,488 lines etc.). If PVLPM moves, cite
 the new commit in the implementing PR rather than silently following it.

## 12. Source references

- PVLPM: `src/plugin.ts`, `src/acp/sessions.ts`, `src/acp/client.ts`,
 `src/acp/permission.ts`, `src/acp/bridge.ts`, `src/bridge.mjs`,
 `src/acp/elicitation.ts`, `src/acp/forms.ts`, `src/acp/compaction.ts`,
 `src/model/prompt.ts`, `src/model/convert.ts`, `src/model/language-model.ts`,
 `src/model/limits.ts`, `src/model/instructions.ts`, `src/model/cost.ts`,
 `src/model/pricing.ts`, `src/catalog.ts`, `src/config.ts`, `src/settings.ts`,
 `src/runtime/*`, `src/title.ts`, `src/log.ts`, `src/notify.ts`, `src/notices.ts`,
 `src/tui.ts`, `src/skill.ts`, `src/redact.ts`, `src/temp.ts`,
 `docs/ARCHITECTURE.md`, `test/*` (44 files).
- Ours: `src/vibe/index.ts`, `src/vibe/activity.ts`, `src/acp/client.ts`,
 `src/acp/fs.ts`, `src/session/manager.ts`, `src/session/types.ts`,
 `src/core/types.ts`, `src/process/{manager,kill,discovery}.ts`,
 `opencode-vibe-provider/src/{index,language-model,sessions,prompt,discovery,
 publish,limits,compaction,permission-bridge,semaphore}.ts`,
 `opencode-plugin/src/{index,execute,rpc}.ts`, `docs/vibe-provider.md`,
 `docs/architecture.md`, `AGENTS.md`, `scripts/audit-mandate.mjs`.

## 13. F12 - Prompt inactivity timeout replaces the fixed 120 s prompt wall-clock (2026-12-12)

Observed live (WSL OpenCode serve, provider `vibe-agent`, `mistral-large-4`):
a first turn seeding ~395k input tokens streamed for 121 s and was cut by
`ACP request session/prompt timed out after 120000ms`, mid-sentence, while
updates were still arriving. Root cause: `AcpClient.request` raced every
method against the fixed `requestTimeoutMs` (default 120 s) with no
activity reset, and the provider passed no override.

Correction (Tier-agnostic core fix, no compaction/seeding changes):

- `session/prompt` now runs under an **inactivity** window
  (`promptIdleTimeoutMs`, default 300_000 ms): the timer resets on any
  `session/update` for that session and on reverse requests carrying the
  session id (permission asks count as activity). Updates for other
  sessions never reset it. Ordinary control requests (initialize,
  session/new/load, set_config_option) keep the fixed timeout unchanged.
- On expiry the session manager sends `session/cancel`, runs cancel hooks,
  closes the store turn (`store.cancel()` turn-closed gate drops trailing
  notifications) and rejects with `PromptIdleTimeoutError`
  (code `prompt-idle-timeout`); a late prompt response is ignored via the
  pending prompt's `timedOut` flag, and provider poison/re-seed recovery
  applies unchanged (no new prompt is dispatched onto an uncertain turn).
- Configurable via client `config.json` (`promptIdleTimeoutMs`), facade
  `config.promptIdleTimeoutMs` (now `Partial<Pick<...>>`), and provider
  plugin option / `vibe-agent.json` shared key. No global timeout raised,
  no total-duration cap introduced.

Coverage: fake-agent scenarios `prompt-slow-stream` (12 chunks/120 ms) and
`prompt-stall` (silence until cancel, then late chunks + late response);
AcpClient unit tests (activity reset, foreign-session isolation, reverse
request activity, fixed timeout retained); SessionManager unit tests
(beyond-fixed-timeout completion; idle timeout cancels agent-side, drops
late response/updates, accepts a new prompt); integration suite
`prompt-idle-timeout.test.ts`; config/defaults and provider settings
tests. Gates at correction time: root unit 245 + integration 46, provider
159 (incl. real-server loading), build/typecheck/lint clean,
`audit:mandate` clean (107 files). Delegate suites: the delegate package
was removed at R19, so the provider/facade suites above are the applicable
consumer coverage. A running OpenCode serve must restart to load the fix.

## 14. F13 - Plugin-created elicitation forms are not live-pushed to GUI/TUI clients (2026-12-12)

Observed live (WSL serve, OpenCode 2.5.1): Vibe's `ui.ask_user_question`
tool stayed `running` for many minutes with no question UI in the active
client. Investigation on a throwaway real serve (probe plugin + real TUI
under pty, no model prompts):

- Plugin API `session.form.create/list/get/reply/cancel`, HTTP
  list/reply, and plugin event subscription (`form.created/replied`)
  all work; the form is created under the correct session and answers
  resolve it.
- `form.created` envelopes **differ by creation path**: HTTP-created
  forms carry `location:{directory}`; plugin-created forms (promise and
  effect flavors alike, including with an extra `location` input, which
  the server ignores) carry **no location**. Location-scoped GUI/TUI
  subscriptions therefore never receive plugin-created forms live.
  Pre-existing forms render on client open via list hydration; the form
  payloads themselves are identical across paths. `Form.Detail` has no
  viewed/seen signal (state is pending/answered/cancelled only), and the
  plugin context exposes no client-visibility signal or publish API.

Correction (provider-side, native interface retained): `handleElicitation`
now cancels a form that stays unanswered past `DEFAULT_UNSEEN_GRACE_MS`
(120 s) and resolves the elicitation as `cancel`, so Vibe restates the
question in chat instead of hanging for the 30-minute bound. Answers
inside the grace window (including after client hydration/reopen) resolve
normally; abort/overall-timeout semantics unchanged; capability stays
advertised when the host form domain exists (host supports forms; only
the live push is broken upstream). No custom UI or polling replacement.

Coverage: unit tests for grace cancel + in-grace accept
(`elicitation.test.ts`); real-server suite
`tests/integration/form-visibility.test.ts` pinning all four behaviors
(API lifecycle, upstream live-push gap, hydration render, HTTP live
render); end-to-end suite `tests/integration/elicitation-e2e.test.ts`
(fake ACP agent `elicit` scenario through the real provider on a real
serve: HTTP form answer resumes the turn with the answer, grace expiry
cancels the form and the turn continues in chat; the fake agent also
answers the billing reads so provider turns proceed). Grace is
configurable (`elicitationUnseenGraceMs` plugin option /
`vibe-agent.json`). Interactive pty-TUI verification added: hydrated
form dock renders options/hints and a single Enter answers it (form
resolves with the selected value); the installed serve's OpenAPI surface
exposes no model-free native-question trigger (native tool is
model-invoked only), so same-installation comparison uses HTTP-created
forms as the server-internal path proxy. A session-switch/reconnect
TUI test (dock on session A, absent on B, re-rendered back on A, Enter
answers) is included. **Visibility requirement status:** preferred
step 2 (live appearance in an already-open client) was upstream-blocked
on the plugin-ctx path (proven in the real TUI for both plugin flavors;
user-observed on Windows Desktop + WSL TUI over a plain serve).
PVLPM comparison (2026-12-13) found the proven alternative: create
forms over the PID-verified loopback HTTP service API, whose events
carry the location tag. Adopted as primary (`src/form-service.ts`):
live rendering verified end-to-end in the embedded TUI on 2.5.1
(serve and Desktop-bundled CLI both verified 2.5.1); plain
`opencode serve` (no registration) falls back to the plugin surface +
hydration + grace-cancel. Cancellation follow-up: ACP
cancel/decline carry no content, so the provider seed now instructs
the model to restate cancelled/unanswered questions in chat and never
claim to be waiting (`ELICITATION_FALLBACK_GUIDANCE`); user-dismissed/
abort/overall-timeout -> cancel, unseen-grace expiry -> host-cancel +
cancel, creation unavailable/gone -> decline, answered -> accept.
Gates: provider 182 tests (incl. loading; boot retries guard
load-sensitive flakes), root 245 unit + 46 integration, audit clean.
Restart a running serve to load the fix. Follow-up: the R15-bridged
native `question` fallback (file-only `hostTools: ["question"]`) was
tested end-to-end on a plain serve with elicitation unavailable - dock
renders live, Enter answers, turn resumes via bridge result - so a
tested fallback exists alongside loopback elicitation (preferred,
30-minute bound) without exposing tools by default. Topology
confirmation (upstream #49269, live machine inspection 2026-12-13):
Desktop's managed WSL sidecar (`serve` on 3855, parent `/init`) is a
separate process from the shared background service (stopped, stale
registration); both share the SQLite DB but not event buses - proven
by an isolated two-server replication (session crosses via DB,
`form.created` and the form itself never cross). In Desktop WSL
sessions the provider therefore loads in the sidecar, loopback refuses
the foreign/stale registration by PID design, and the plugin fallback
+ grace applies. Recommended permanent configuration: start the WSL
shared service (`opencode service start` or via TUI/desktop-managed
service) and connect Desktop to it as a custom server
(`http://127.0.0.1:49374`, password from `service.json` entered in the
Desktop UI only) instead of the managed WSL integration; then the
provider loads in the shared process, PID matches, and loopback forms
render live (embedded-TUI proof; Desktop-side check is a user step,
recorded as unverified until observed). No provider code change is
warranted for this topology issue.

**Final status (2026-12-13, F13 consolidated commit).** Shipped
behaviour: loopback HTTP form surface primary where a registered
service exists (`src/form-service.ts`: `Service.discover()` +
`Service.headers()`, PID proof `server.info().pid === process.pid`,
3 discovery attempts, foreign/stale registrations refused by design,
never retried into a foreign service; `@opencode/client` 2.5.1 exact,
promoted from transitive to direct dependency, lockfile updated).
Plugin `ctx.session.form` fallback otherwise, with hydration rendering
and the 120 s unseen-grace cancel (`elicitationUnseenGraceMs`);
live-visible surfaces are never grace-cancelled. Broken loopback
surfaces mark unusable and re-probe on the next question; when
elicitation is advertised but no surface answers at call time the
handler declines rather than hanging. Cancellation semantics:
answered -> accept; user-dismiss -> cancel; abort/overall timeout ->
cancel; grace expiry -> host-side cancel + cancel; creation
unavailable/gone -> decline. The seed's
`ELICITATION_FALLBACK_GUIDANCE` makes the model restate cancelled/
declined questions in ordinary chat and never claim to be waiting
(prompt-level; model compliance is not guaranteed). The R15 bridged
native `question` tool remains a tested fallback when elicitation is
unavailable and the operator file-enables `hostTools: ["question"]`
(bridge still off by default). Evidence (2026-12-13 run): provider
unit 192/192 (elicitation/form-service/settings/prompt subset 31/31);
real-server suites - form-visibility 8/8 (API lifecycle, upstream
gap pin, hydration, HTTP live render, interactive keystroke answer,
session-switch reconnect, two-server topology #49269),
elicitation-e2e 4/4 (answer resumes turn, grace expiry resumes in
chat, loopback form appears live in embedded TUI and Enter answers,
bridged question dock live on plain serve), provider loading 1/1,
provider fake-agent integration 12/12; root unit 256/256, root
integration 49/49; build/typecheck/lint clean, `audit:mandate`
clean (111 files), packed smoke PASS. **Preserved limitation: the
Windows Desktop app connected through Desktop's WSL-managed sidecar
server does NOT receive live form delivery** (provider loads in the
sidecar process; loopback PID-refuses the registration by design;
plugin fallback + grace applies). This is not fixed and the fallback
must not be removed on its account; the recorded remedy is user
configuration (WSL shared service + Desktop custom server), whose
Desktop-side live rendering remains user-verifiable and unverified
here. Restart a running serve to load this behaviour.

## 15. N1/N2/N3/N17 implementation (2026-12-13, from docs/research/pvlpm-comparison.md)

Four immediate items from the post-R19 PVLPM comparison, implemented
without disturbing the F13 working tree (pre-change patch backed up to
/tmp/opencode/pre-n123-wt.patch; all edits additive in shared files):

- **N1 Host retry veto - Implemented + Verified.** `index.ts` registers
  `ctx.session.hook("retry", ...)` scoped `{providerID: PROVIDER_ID}`
  (shape verified in installed `@opencode/plugin` 2.5.1 promise types:
  `SessionRetry`, mutable `decision`, `ModelHooks` provider scoping);
  the handler re-checks `event.model.providerID` before setting
  `decision = {retry: false}` and is disposed with the other session
  hooks. Other providers' decisions are untouched (unit: vetoed for
  `vibe-agent`, unchanged for `anthropic` - `plugin.test.ts`).
- **N2 Fork `_meta.messageId` - Implemented + Verified.**
  `SessionManager.fork` sends the boundary both top-level and in
  `_meta` (Vibe's router drops unknown top-level fields per PVLPM).
  Root unit wire test captures raw fork params (both fields present;
  capability refusal sends nothing); fake agent records
  `metaMessageId` and the provider fork e2e asserts it equals the
  top-level id. Rewind unchanged.
- **N3 FileSessionStore cross-process lock - Implemented + Verified.**
  `save()` now runs the whole read/merge/write/rename sequence under
  an exclusive lockfile (`wx` create, random token, token-checked
  release): live holders are polled (default 5 s, then the save fails
  closed - every caller already treats persist failure as
  refuse/stale); holders with a dead pid, or older than the 10 s stale
  bound, are stolen; unparseable lockfiles get a 1 s create grace.
  Tmp files are pid+UUID named. Tombstones, 50-row/1 MiB bounds and
  the v1 file format are unchanged; no new dependencies
  (`node:crypto` `randomUUID` only). New `tests/unit/store.test.ts`:
  in-process lock semantics (stale steal, live-holder timeout writes
  nothing, unparseable grace, no tmp/lock leftovers) plus genuine
  two-process tests against the built store (20+20 fat rows all
  preserved) and killed-holder recovery (SIGKILL mid-loop, next writer
  steals the dead lock). Discrimination check: with the pre-N3 store
  temporarily restored, the two-process test fails (30/40 rows);
  restored, 6/6 pass.
- **N17 Documentation - Implemented.** `docs/acp-compatibility.md`:
  fork and set_config_option rows corrected with a dated correction
  note (T20 record otherwise preserved), section 8.3 gap list fixed.
  `AGENTS.md` known-gaps corrected. `docs/vibe-provider.md`: stale
  "no host-tools bridge" sentence replaced; the 15-minute idle default
  recorded as a deliberate choice vs PVLPM's 5. Provider `NOTICE` now
  lists `src/form-service.ts` and the retry veto. Historical QA and
  architecture records untouched.

Gates (2026-12-13): root build/typecheck/lint clean, `audit:mandate`
clean (108 files), root unit 247/247 (245 + 2 fork tests). Provider
build/typecheck clean, provider suite 189/189 (29 files; includes the
6 new store tests). Root integration: `prompt-idle-timeout.test.ts`
flaked twice under full parallel load (initialize >900 ms bound) and
passes alone 2/2 - pre-existing timing sensitivity, unrelated to these
changes (fork path untouched by that suite); re-run failing files
alone per AGENTS.md before treating as a bug. No defaults changed, no
security controls weakened, no commit made.
## 16. Phase B: N11 (Windows CI / tree verification / packed smoke) + N5 (bridge Node discovery) (2026-12-13)

From docs/research/pvlpm-comparison.md Phase B. F13 + N1/N2/N3/N17
working-tree changes preserved (pre-change backup
/tmp/opencode/pre-phaseB-wt.patch; edits additive in shared files).

- **N5 bridge Node discovery - Implemented + Verified.** New
  `opencode-vibe-provider/src/bridge-binary.ts`: resolves the interpreter
  Vibe spawns `bridge.mjs` under via the core discovery chain -
  `VIBE_AGENT_BRIDGE_BINARY` override first (validated; an invalid
  override fails closed to "bridge disabled", never silently falls
  through to another install), then `node` on PATH, then standard
  per-platform Node locations (win32 `ProgramFiles\nodejs` etc.,
  darwin `/opt/homebrew/bin`, linux `/usr/local/bin`). Never the bare
  string `"node"`, never `process.execPath`. Core support:
  `discoverExecutable` now honors caller-supplied known locations for
  non-default bare names, and the facade re-exports
  `discoverExecutable`/`resolveExecutable` + discovery types.
  `index.ts` resolves only when `hostTools` is requested; on failure it
  warns with the resolver's diagnostic and leaves the bridge undefined
  (provider keeps serving; sessions advertise no bridge tools).
  Tests: `bridge-binary.test.ts` (7: PATH hit, restricted-PATH known
  location, win32 `.exe`, valid/bare/invalid overrides, missing
  everywhere incl. execPath-not-consulted), core discovery custom-name
  tests (2) in `process.test.ts`, plugin-level invalid-override test
  (provider publishes models, bridge disabled, exit listeners restored).
- **N11 process-tree verification - Implemented (Linux-verified;
  Windows expectations encoded for CI).** New fixture
  `tests/fake-agent/tree-fixture.mjs` (root -> child -> grandchild,
  pid files, hang) with two `process.test.ts` cases that run on ALL
  platforms (not gated by HAS_SUBPROCESS_TESTS): intact tree is fully
  killed by shutdown on Linux (verified locally); orphaned grandchild
  (intermediate parent exits) is reached by the POSIX process-group
  kill (verified locally) and is a **documented miss on win32**
  (`taskkill /T` walks the live parent chain; the reparented
  grandchild survives) - asserted as the expected outcome with direct
  test cleanup, not marked passing. The win32 side is verified by the
  new CI job's first run, not by a local Windows host (none here).
- **N11 Windows CI - Implemented (pending first-runner evidence).**
  `.github/workflows/ci.yml` gains `verify-windows` (windows-latest,
  Node 20): root build + `tests/unit/process.test.ts`, provider
  build/typecheck + full `tests/unit`. The comprehensive Linux suite
  (all integration + loading) stays on Ubuntu. YAML validated locally;
  the exact job commands were run locally on Linux (green, below).
- **N11 packed-artifact smoke - Implemented + Verified locally.**
  `scripts/smoke-packed.mjs` (Node builtins, async `spawn` only -
  lint/audit clean): packs both packages, installs each tarball in a
  clean temp tree, asserts contents + runtime deps
  (`@agentclientprotocol/sdk`, `zod`, `diff`; `@opencode/plugin`),
  runs the installed CLI `--check` against the fake agent
  (`result: ok`), asserts provider `dist/bridge.mjs`, and imports the
  installed provider entry. The provider's `file:..` workspace dep is
  rewritten in the staged copy to the staged root package (the shape a
  published pair would have). Wired into the Ubuntu CI job.

Gates (2026-12-13): root build/typecheck/lint clean, audit clean
(111 files); root unit 251/251 (247 + 2 discovery + 2 tree); provider
unit 174/174; provider fake-agent integration 10/10 (bridge-wiring
change regression check); root cli/vibe/acp integration 18/18;
packed smoke PASS (local + script is CI-wired). Full provider suite
not re-run this phase (last full run 189/189 at sec. 15; Phase B
touches bridge construction only, covered by unit + fake-agent
integration above). Remaining limitations: win32 orphan containment
(see above; Job Objects remain the only known fix and stay rejected
per comparison sec. 7 - Bun FFI vs Node portability); Windows CI
first-runner results pending; macOS paths remain unit-simulated.
No commit made.

## 17. Phase C: N4/N6/N7/N9/N10 (2026-12-13)

From docs/research/pvlpm-comparison.md Phase B/C ordering (this phase
is the comparison's section 6 items N4, N6, N7, N9, N10). Each item
was reproduced or investigated before correction; F13 + prior-phase
working-tree changes preserved (backup /tmp/opencode/pre-phaseC-wt.patch).

- **N4 Fork/rewind boundary semantics - Implemented + Verified
  (genuine discrepancies reproduced first).** Three defects, all
  reproduced red before fixing: (1) the host `session.forked` payload
  carries `boundary {type:before|through, messageID}` + `parentID`
  (installed 2.5.1 schema) but our handler discarded the type, so
  `through(user)` collapsed to `before(user)` - off by one entry,
  redelivering a message the forked Vibe session already held;
  (2) revert rewound the last RETAINED entry instead of the entry
  CONTAINING the target - with real `_rewind/to` semantics (drop
  named entry and after; PVLPM client + fake, citing agent.py) that
  deletes one extra entry: silent context loss. Our fake agent
  implemented the opposite (keep-named) semantics and masked it -
  corrected to drop-named. (3) `session.forked` names the CHILD
  session; our handler looked the child up in the registry (absent)
  and no-oped, so native fork never fired from a real host event.
  Fix (adapted from PVLPM `contextIndex`/`EDGE_CUTS`): per-message
  places in context snapshots; retained-count via edge rules
  (`before`: entries ending <= index; `through`: <= index+1; rewind:
  containing entry, retained = entries before it - stored
  pendingRevertCut numerics are unchanged, no store version bump);
  parent->child forks execute on the parent (serialised on its queue,
  raw client fork + release, parent active session untouched) and are
  adopted trimmed on the child's first turn via memory-only
  `pendingForks` (restart between event and first turn falls back to
  seeding, as in PVLPM). Packed-entry before-edges with no journal
  edge fall back to seeded restart (PVLPM semantics; the pre-N4
  same-session test expectation was updated accordingly). Tests:
  6 new unit boundary cases + corrected legacy fork/revert cases
  (`fork-rewind.test.ts` 12/12), wire e2e fork (through) + rewind
  (journal-1) updated and passing.
- **N6 Withdrawn steer tracking - Implemented + Verified.**
  `pendingSteer: boolean` replaced by bounded per-turn set
  (`pendingSteers`, cap 16); `withdrawSteer` on `session.inbox.cancelled`
  (wired beside `withdrawWake`); acceptance fires only when a
  non-withdrawn steer remains. Own-message/parked/no-turn guards
  unchanged. Tests: withdrawn-before-acceptance (no cancel), two
  steers one withdrawn (one cancel), bound behavior - host-tools
  suite green.
- **N7 Elicitation handshake recovery - Implemented + Verified.**
  `AcpClient` initialize now (a) distinguishes finite JSON-RPC refusal
  codes from transport failures (string-coded/timeout/codeless errors
  are never retried as refusals; codeless dead-connection failures
  normalize to `ConnectionClosedError`), (b) retries exactly once
  without elicitation only on a live connection, (c) on
  refusal-ended-connection throws new
  `ElicitationRefusedConnectionEndedError` (code
  `elicitation-refused-ended`) instead of retrying on the corpse.
  Initialize runs on the raw SDK request (timeout race only): our
  disconnect race otherwise swallowed the refusal before
  classification (found by failing unit test). Facade: on the typed
  error, closes the client, shuts the child down and confirms exit
  (waitForExit + not running) BEFORE spawning the replacement without
  elicitation; unconfirmed teardown rethrows (never spawns beside).
  One replacement only. Fake-agent scenarios `init-refuse-elicitation`,
  `init-refuse-elicitation-close`, `init-crash` (+README). Tests:
  5 in-process unit cases (live retry, ended signal, transport death,
  no-advertise no-retry, one-retry limit) + 3 facade subprocess cases.
- **N9 Cache-read accounting - Verified no-op (no code change).**
  Investigation: PVLPM 0.4.2's shipped `usageOf` is byte-identical to
  ours (`cacheRead: counts.cached`, undefined when absent; the 0.4.2
  "known zero" fix was the `noCache` computation via
  `read = cached ?? 0`, already ported in R7). AI SDK types allow
  `undefined`; no installed host-contract evidence contradicts it.
  Emitting `cacheRead: 0` therefore has no evidence basis and was not
  done. Added 6 pinning tests (absent / explicit zero / positive /
  above-input / unknown-input / bracket-absent) proving noCache
  correctness in `usage.test.ts`.
- **N10 Profile switch + retrying - Implemented + Verified.**
  `config_option_update` for the entry's Vibe session drops the
  model/thinking pin and allowance check (`checkedModel`), so the
  next turn re-writes with confirmation and re-reads the account.
  `_session/retrying` (unknown-notification subscription per entry)
  surfaces as one sanitized (controls stripped, whitespace collapsed,
  category <=40 / detail <=200 chars) text line via
  `announceNotice`, suppressed when not streaming, during recovery,
  while parked, or for another session's id. Fake-agent modifiers
  `profile-switch` / `retrying` (+ dirty payload). Tests: unit
  (emit/suppress guards, pin rewrite via stub eventsOnRun) + wire
  integration (profile-switch two model writes; retrying line present,
  bounded, control-free). Park/recovering suppression shares the one
  early-return guard test-covered for wrong-session/no-turn; park and
  recovery paths are code-verified, not separately choreographed.

Gates (2026-12-13): root build/typecheck/lint clean, audit clean
(111 files); root unit 256/256, root integration 49/49 (clean run;
the prompt-idle-timeout flake from sec. 15 did not recur); provider
typecheck clean, provider unit 192/192, provider integration 25/25
(4 files incl. real-server loading, elicitation e2e and
form-visibility conditional suites). No defaults changed, no new
dependencies, no commit made.

## 18. Final consolidation of Phases A-C (2026-12-13)

Re-verification pass over secs. 15-17 before committing. No new
features; no defaults changed; no commit made by this pass.

- **D4 discrepancy resolved - same checks, outdated prose.**
  The four D4 live points defined at R15 (context-hook wakes;
  inbox-id == message-id; permission.asked payload/source.id;
  continuation shape) were executed 2026-12-12 in an isolated
  interactive instance and all PASS on runtime evidence
  (`docs/qa/phase3-d4-live-verification.md` checks 1-4 map 1:1:
  park/continuation, wake exactly-once, inbox/message-id by direct
  same-run ID comparison `msg_267b1e61400103X6LaPXz25gpi`,
  permission-ask rejection ~24 ms). Roadmap sec. 10 D4 and the QA
  report already recorded this correctly. The PVLPM comparison
  report and `docs/vibe-provider.md` instead restated the
  pre-verification gate ("default-off until the points pass",
  "after D4 live verification") - demonstrably outdated, now
  corrected in those two places and in the comparison's N15/sec. 7
  text. Historical prerequisite statements in secs. 4/9 above are
  left as written and superseded by this note. What remains gated
  is only N15's owner default-on/"auto" decision: D4 verified
  explicit-list mode live, not auto advertisement. F13 (sec. 14,
  elicitation form delivery) is a separate surface with separate
  evidence and is unaffected by this reconciliation.
- **prompt-idle-timeout flake fixed (test-only).** Root cause: the
  test bounded the fixed-timed initialize/session-new handshake at
  900 ms, which parallel-load scheduling repeatedly exceeded.
  Fix scales both sides with multi-second margins instead of
  touching production timeouts: fixed request timeout 4 s,
  fake `prompt-slow-stream` now 24 chunks x 250 ms (~6 s), idle
  window unchanged at 5 s (gaps 250 ms). Asserts duration > 4 s.
  Evidence: file passes alone (2/2), 3 concurrent instances (2/2
  each), and inside the full parallel root integration suite.
- **N1-N11/N17 re-verified against source** (retry hook
  registration + dispose; fork `_meta` at manager.ts; store
  lockfile/steal/unique tmp; boundary places/pendingForks/edge
  cuts; steer set cap 16 + withdrawal wiring; finite-code gate +
  typed error + facade confirmed-teardown replacement; bridge
  resolver never consulting execPath (comments only) and never
  emitting bare "node"; profile-switch pin drop; win32 orphan
  expectation asserted as documented miss; packed smoke).
  Remaining limitations unchanged and honest: win32 tree/CI
  first-runner evidence pending; N2 fork `_meta` and host
  fork-event flow unverified on live vibe-acp (manual session
  only); N10 park/recovery suppression shares the tested guard
  but is not separately choreographed; packed smoke rewrites the
  provider `file:..` dep in its staged copy.
- **Commit separability proven in a scratch clone** (not this
  repo): applying phase-only patches (derived from the pre-phase
  backups in /tmp/opencode) onto HEAD in order A, B, C succeeds
  for all code files; the only manual grafts are docs appends
  (roadmap/QA sections, fake-agent README rows), two
  `vibe-provider.md` paragraphs, and one import line in
  `provider/src/index.ts` whose context is the F13 form-service
  import. F13 (15 entries: 11 tracked files untouched since the
  pre-A backup plus form-service and its 3 test files) is
  separable and stays uncommitted under its own future breakdown.
  Proposed commits: one per phase (A/B/C message heads as in the
  consolidation report), then the comparison report as its own
  docs commit, then the two consolidation commits (test
  stabilization; D4 record reconciliation). Awaiting owner
  authorization - none created by this pass.

Gates (2026-12-13, consolidation run): root build/typecheck/lint
clean, `audit:mandate` clean (111 files); root unit 256/256, root
integration 49/49 (prompt-idle-timeout green inside the parallel
suite); provider build (incl. `dist/bridge.mjs`) + typecheck clean,
provider unit 192/192, provider integration 25/25 (4 files incl.
real-server loading); `scripts/smoke-packed.mjs` PASS.
