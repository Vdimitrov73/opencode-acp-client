# Phase 3 D4 Live Verification

Date: 2026-12-12. Scope: the four live-verification points gating any
`hostTools` default-on decision (roadmap R15/D4). Executed by the agent in
an isolated interactive OpenCode instance under explicit user authorization
(existing Vibe account, minimum necessary requests, no PAYG/billing changes,
no credential access, normal configuration untouched).

## Method and isolation

- Binary: `~/.opencode/bin/opencode` v2.5.1 (the installed build), TUI
  driven in a tmux PTY (`--standalone`), i.e. a real interactive host loop -
  not `opencode run`, not an API harness.
- Isolation: `OPENCODE_CONFIG_DIR=/tmp/opencode/d4-config`,
  `XDG_DATA_HOME=/tmp/opencode/d4-data`, disposable workspace
  `/tmp/opencode/d4-ws` containing one harmless file (`hello.txt`: "The
  launch code is KESTREL-42."). Temporary config registered only the
  `opencode-vibe-provider` plugin (repo build) and model
  `vibe-agent/deepseek-4.1`; `vibe-agent.json` contained exactly
  `{"hostTools": ["subagent"]}`.
- Model variant pinned to `high` in the temp config after a live finding
  (below). Default model call count: 7 Vibe turns + 2 host subagent turns.
- After testing: tmux instance stopped, all temp dirs removed, no
  bridge/vibe processes left (verified via process list), real
  `~/.config/opencode/opencode.json` md5 unchanged
  (`5dd9f2942ce5f5012b517f44de984f69` before and after), no
  `vibe-agent.json` created in the real config dir. `hostTools` remains
  disabled by default in the shipped settings resolution.

## Check 1 - Park and continuation: PASS

Prompt instructed the model to call the `opencode-host` MCP `subagent`
tool (not Vibe's native `agents.spawn`) to read `hello.txt`.

Evidence (isolated host DB, `session_part`):

- Parked tool part `id: "host-1"`, `name: "subagent"`, `executed: false`
  (provider-injected host call), followed by the host's own execution
  part `name: "mcp_opencode_host.subagent"`, `executed: true`.
- The assistant message that carried the park finished with
  `finish: "tool-calls"`, `rawFinish: "tool_calls"` - the stream ended at
  the park exactly as designed.
- Continuation succeeded: the model confirmed the subagent launched,
  received `returned sessionID`, and ended its turn normally, quoting
  the code only from its own confirmation read at that point.

An earlier attempt in the same session (before two fixes below) showed
the model using Vibe's native `agents.spawn` instead; after explicitly
naming the MCP tool it used the bridged one. Vibe's descriptor cache
(`~/.vibe/logs/mcp-descriptors/.../f1d2fcd4....json`) confirms the
advertised `subagent` descriptor reached Vibe, including our appended
steer sentence.

## Check 2 - Background wake delivered exactly once: PASS

The bridged subagent ran in the background (host semantics). On
completion the host delivered its result as a new message and the Vibe
model relayed it unprompted ("The opencode-host subagent finished and
reported the launch code: KESTREL-42"), exactly once - no duplicate
delivery and no replay refusal in the provider log. Session rows show
three journal covers for the parent session (initial ask, bridged ask,
wake relay), consistent with one wake delivery.

Evidence (isolated host DB, `session_message`): carrying message
`msg_267a99da6001yF4oOoenKSlyIe` on the parent session with
`metadata: {source: "subagent", childID: "ses_d98566265ffeO6X2qnnajtvHoj",
agent: "General", state: "completed"}` and text
`<background-result kind="subagent" ...>`.

## Check 3 - Inbox/message ID consistency: PASS (direct same-run comparison, re-run 2026-12-12)

Re-run with the `session.inbox.delivered` commit path active, in a
fresh isolated instance (same isolation as above; one bridged subagent
launch + its wake):

- Provider session store (`vibe-agent-sessions.json`, parent session
  `ses_d984e4ba2ffepjiY2W3dcprW`): `committedWakes =
  ["msg_267b1e61400103X6LaPXz25gpi"]`, `pendingWakes = []`,
  `messages = 2` (initial ask + wake relay).
- Isolated host DB (`session_message`): exactly one carrying message
  with `metadata.source = "subagent"`:
  `msg_267b1e61400103X6LaPXz25gpi` (child
  `ses_d984e19f5ffe7yuei72WlTAr`, text head
  `<background-result kind="subagent" ...>`).
- **Direct comparison: committed wake ID == carrying message ID**
  (`msg_267b1e61400103X6LaPXz25gpi`, string-identical, single entry).

So the inbox id carried by `session.inbox.delivered` is the carrying
message's id, and our commit path records that same id (also consistent
with the host schema typing `inboxID: Session.Message.ID`). In the
first run the tracking had not engaged (`committedWakes` empty,
delivery rode fingerprint lineage); the delivered-commit fix makes the
provider-side record engage, as this re-run proves.

## Check 4 - Permission ask rejection: PASS

Isolated config was restarted with
`"permissions": [{"action": "subagent", "resource": "*", "effect": "ask"}]`
and the same bridged call was triggered.

Evidence (isolated host DB, `session_part`):

- Parked part `host-1` settled `status: "error"` with
  `error.type: "permission.rejected"` and our diagnostic verbatim:
  "vibe-agent: OpenCode policy asked about a bridged tool, which cannot
  be answered while the call is parked. Allow the tool with an allow
  rule (for example {permissions:[{action:\"<tool>\",resource:\"<resource>\",effect:\"allow\"}]})
  or run it from OpenCode directly; this call was refused and nothing ran."
- Timing: `ran` to `completed` is ~24 ms on the parked part; the whole
  turn (two model calls) finished in ~32 s wall - no 60 s park hang.
- The `permission.asked` payload carried the injected call as its
  source, and the host applied the rejection to that call
  (`mcp_opencode_host.subagent` execution part errored with
  "Provider did not return a tool result" as the rejection propagated).

## Live bugs found and fixed during verification

1. **Billing readers omitted `sessionId`** (critical): live vibe-acp
   rejects `_identity/read`/`_account/read` with
   `Invalid ACP whoami request: sessionId Field required`. Fixed in
   `billing.ts` (`accountReaders` now passes `{sessionId}` from the
   registry's live Vibe session) + unit assertion. Every live turn
   before the fix failed at the gate.
2. **`toolSpecs` mishandled AI SDK v3 tools array** (critical for R15):
   host passes an array of `{type:"function", name, inputSchema}`; ours
   used `Object.entries`, producing numeric tool names. Fixed to array
   iteration by `tool.name`.
3. **Empty tools frame at hello** (critical for R15): during
   `session/new` the live entry's `advertTools` is still empty, and
   `sendAdvertisedTools` preferred it over the pending map, sending
   `tools: []`; Vibe cached zero descriptors and never re-lists. Fixed:
   pending map wins while the entry list is empty, and `openEntry`
   initializes `advertTools` from the request tools.
4. **Revert event names**: host types are `session.revert.staged` etc.,
   not `revert.*` (host logged "ignoring unknown event types"). Fixed
   subscription + handler names; `session.inbox.delivered` commit path
   added (`commitWake`).
5. **Thinking `max` unconfirmable on deepseek-4.1** (fixed after the
   first D4 pass; see Re-verification): with no explicit variant, our
   published strongest default selected `max`; Vibe confirmed the
   session at `high` instead, and the Phase 0 hard failure refused the
   turn ("agent did not confirm thinking selection 'max' ... (value
   'high')"). Discovery now probes confirmability per model on a fresh
   throwaway session (this Vibe build only confirms the first model
   switch per session, diagnosed live), drops clamped levels from
   publication, and publishes the confirmed level as the default.

## Re-verification of bug 5 (2026-12-12, same isolation, no variant pin)

Fresh isolated instance with NO variant pinned (the previously failing
configuration), after the probe fix:

- Discovery cache recorded `deepseek-4.1: confirmedThinking="high"`,
  `thinking=["off","low","high","xhigh"]` (`max` excluded); glm models
  likewise confirmed `high` with `max` excluded; mistral-large-4
  confirmed `high`. No probe warnings in the provider log.
- A default-variant turn ("Read hello.txt and tell me the launch
  code") completed successfully in 10.8 s and reported KESTREL-42 -
  the exact configuration that previously failed with the `max`
  confirmation error.
- Residual: the probe verifies only the strongest advertised level;
  intermediate levels (e.g. `xhigh` on deepseek-4.1) are assumed
  confirmable. An explicitly selected clamped level still fails
  closed at turn time by design.

## Verdict

All four D4 checks pass on live evidence (check 3 by direct
same-run ID comparison on the re-run). The default-on decision (roadmap D4) is now the user's: the
technical gate is satisfied, with fixes 1-4 landed and fix 5 recorded
as an open product decision. `hostTools` remains off by default in
this working tree.

## Phase 3 closeout (2026-12-12)

Final statuses:

| Item | Status | Evidence |
|---|---|---|
| R15 host-tools bridge (auth, park/continue, permission-ask) | Verified, OFF by default | Checks 1+4 above; bridge/host-tools unit + fake-agent wire e2e |
| R15 wake delivery + inbox/message ID | Verified | Checks 2+3 above (direct ID comparison) |
| R16 native fork/rewind + foreign catch-up | Verified | fork-rewind unit suite + fork wire e2e (journal-0); rewind stub-level |
| R17 prestart spare lifecycle/cleanup | Verified | Spare unit adoption test; integration orphan checks after disposeAll |
| Thinking confirmability fix (bug 5) | Verified live | Re-verification section above; discovery clamp tests |

All-advertised-levels verification evaluation (roadmap D7): probing
every level of every model was evaluated and NOT adopted. It would
cost one fresh spawn per (model, level) - up to ~30 spawns per
uncached discovery versus 5 today - and each probe writes the shared
Vibe user config (model + thinking defaults), leaving the last probed
values as the user's new defaults. The strongest-only probe captures
the observed failure mode (Vibe clamps the strongest advertised level,
e.g. max->high on deepseek-4.1); intermediate levels are assumed
confirmable, and an explicit selection of a clamped intermediate
level still fails closed at turn time (loud, safe). Revisit only if a
live intermediate-level clamp is observed.

Recorded security/product decisions: `hostTools` stays disabled by
default (explicit per-tool allowlist in vibe-agent.json only);
thinking confirmation stays fail-closed (an explicitly selected level
is never silently downgraded - only the published default is probed).

Final gate results at closeout: root build/typecheck/lint/audit clean
(audit scans 155 files); root unit 333 + integration 49; provider
142 tests (unit + fake-agent integration + real-server loading);
delegate 365. Remaining limitations: `_rewind/to` wire scenario is
stub-level only; the TUI cost footer (R18 deferral) is still absent;
the spare's cold-start benefit is unmeasured live.
