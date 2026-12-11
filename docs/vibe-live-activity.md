# Vibe Live Activity panel

The OpenCode plugin (`opencode-plugin/`, tool `delegate_to_mistral_vibe`) can
show what Mistral Vibe is doing while a delegation runs, inside the OpenCode
TUI, in a `session.panel` panel named
`opencode-acp-client.vibe-activity`.

The panel is informational. It does not call Mistral, does not talk ACP, does
not spawn a second `vibe-acp`, and grants no permissions. Approvals still arrive
through OpenCode's native permission prompt (see
[plugin-security.md](plugin-security.md)).

Supported: **OpenCode v2 (any v2 release) with the V2 plugin API
(`@opencode/plugin@^2.0.0`)**. The version gate is the major version, not a
release pin, so a binary updated in place on either connection keeps working;
v1 (no V2 plugin API) and v3+ are not supported. Both of the user's OpenCode
connections are in scope: the Windows host and Debian WSL. Version-specific
observations below come from the installed `opencode v2.4.1` and
`opencode v2.4.5` binaries (see
[opencode-plugin.md](opencode-plugin.md#supported-versions)); one live
read-only delegation has run through the plugin (2026-12-11), but the panel
has not been observed during a live prompt. The plugin package is
`opencode-vibe-delegate` 0.1.0.

## What it shows

A panel appears for the OpenCode session that started the delegation:

- header: short invocation id, status (`running`, `cancelling`, `completed`,
  `cancelled`, `failed`, `exited`), OpenCode session id, elapsed time, Vibe
  agent name and version when reported, and the working directory on wide
  panels;
- an invocation selector when more than one delegation is tracked, each with
  its own state (no global merging);
- the current activity line;
- the plan, updated in place (one entry per item; no duplicates);
- live assistant text, coalesced into a short incremental feed;
- tool activity: title, kind, status, path, and a capped diff preview for a
  running or failed tool (completed tools stay collapsed);
- permissions as an informational list - the bridge, not the panel, decides;
- one deduplicated usage line (context used/size, cost when Vibe reports it);
- a result summary once the invocation closes: status, duration, stop reason,
  exit code, touched files, errors and the final response.

A neutral `Reasoning` indicator appears while Vibe is thinking. No reasoning
text is ever shown (see "Thought content is excluded everywhere").

Panel keys (active only while the panel is focused):

| Key | Action |
| --- | --- |
| Up / Down | Scroll one line |
| PageUp / PageDown | Scroll one page |
| Home / End | Jump to the start or end |
| `[` / `]` | Select the previous / next invocation |
| Esc | Close the panel (releases it; never cancels Vibe) |

Below 60 columns the panel renders compact one-line rows and hides diff
previews. The host decides the final presentation and width; the requested
`panel` presentation can be shown fullscreen.

## Opening it

- Slash command `/vibe-activity` toggles the panel. The slash command, the
  command palette entry and `keymap.dispatch("opencode-acp-client.vibe-activity.toggle")`
  are always available.
- `ctrl+shift+v` is the default bind (`ctrl+shift+v` has no match in the stock
  2.4.1 binary). Set `options.keybind` on the plugin entry to use another key.
  A conflicting bind never throws; the panel notes
  `shortcut already in use - use /vibe-activity` and the slash command remains
  the guaranteed path.
- Auto-open: the panel opens once per invocation when that invocation's
  OpenCode session is the session currently on screen. It never steals focus.
  Set `options.autoOpen: false` on the plugin entry to disable it.
- Closing the panel calls only `panel.close()`: a client-side release with no
  RPC, no abort signal and no cancel path. Vibe keeps running; the delegation's
  result still arrives in the conversation.

Example entry in `opencode.json` (all options are optional):

```json
{
  "plugins": [
    {
      "package": "/mnt/c/Users/Administrator/Claude_Code/opencode-acp-client/opencode-plugin",
      "options": {
        "concurrency": 1,
        "autoOpen": true,
        "keybind": "ctrl+shift+v"
      }
    }
  ]
}
```

`concurrency` is the server plugin's slot count (default 1). `autoOpen` and
`keybind` are read by the TUI entry only; the server plugin ignores them.

## Architecture

```
vibe-acp subprocess (untrusted output)
  -> ACP session/update -> src/acp/client.ts dispatch
  -> src/vibe facade -> src/vibe/activity.ts mapper   [sanitize layer 1]
     -> onActivity(ActivityEvent)
  -> opencode-plugin/src/execute.ts (invocationId + opencodeSessionID tagging)
  -> opencode-plugin/src/activity/sanitize.ts         [sanitize layer 2]
  -> opencode-plugin/src/activity/store.ts (seq assigned before emit)
  -> opencode-plugin/src/activity/publisher.ts (coalesce/throttle, FIFO)
  -> ctx.rpc.register(...).events.emit("activity", event)
  -> OpenCode event bus: rpc.opencode-acp-client.vibe-activity.activity
  -> plugin TUI entry: context.client.rpc(DEF).events.on + snapshot replay
  -> panel (session.panel)
```

- The package has two entries resolved by subpath exports:
  `exports["."]` -> `dist/index.js` (server plugin: tool, Vibe lifecycle,
  permissions, RPC registration) and `exports["./tui"]` ->
  `dist/tui/index.js` (TUI plugin: slot claim, keymap layer, RPC client,
  panel). There is no top-level `tui` or `rpc` field.
- `opencode-plugin/src/rpc.ts` is the shared contract, id
  `opencode-acp-client.vibe-activity`. It is a plain JSON-Schema literal with a
  type-only SDK import, so it loads on both entries and the emitted
  `dist/rpc.js` has no runtime imports.
- The store and publisher live in the long-running server plugin process.
  The TUI entry only reads.
- A throwing TUI entry cannot break the server plugin: loading failures are
  logged (`WARN stage=read` / `stage=setup`) and the tool plus RPC keep working.

## RPC contract

Methods (all inputs/outputs are plain JSON Schema, validated by the host):

| Method | Input | Output |
| --- | --- | --- |
| `listInvocations` | `{}` | `{ invocations: InvocationSummary[] }` |
| `getSnapshot` | `{ invocationId }` | `{ invocation: InvocationSummary, events }` |
| `getEventsAfter` | `{ invocationId, afterSeq }` | `{ events }` |
| `getLatestState` | `{}` | `{ invocations: InvocationSummary[] }` |
| `handshake` | `{}` | `{ ok: true, plugin, version }` |

One event, `activity`, with bus type
`rpc.opencode-acp-client.vibe-activity.activity`. The panel subscribes to it and
uses `listInvocations`, `getSnapshot` and `getEventsAfter`; the other two
methods are part of the contract for clients and tests.

Event shape: base `{ invocationId, at, sessionId? }`; every wire event adds
`opencodeSessionID` and a per-invocation `seq`. 25 types:

- lifecycle: `invocation_started`, `process_started`, `acp_initialized`,
  `session_created`, `prompt_submitted`, `completed`, `cancelled`, `failed`,
  `process_exited`;
- assistant: `assistant_chunk`, `assistant_completed`, `reasoning_activity`
  (`{ active }` only), `plan_updated`;
- tools: `tool_started`, `tool_updated`, `tool_completed`, `tool_failed`;
- permissions (informational): `permission_requested`, `permission_approved`,
  `permission_rejected`, `permission_timed_out`;
- usage/diagnostics: `usage_updated`, `retrying` (reserved; no v1 path emits
  it), `warning`, `error`.

### Replay and deduplication

SSE is live-only: events emitted before a client subscribes are lost, and
nothing is persisted on the client side. The TUI therefore:

1. subscribes to `activity` first;
2. then lists invocations and replays each with `getSnapshot`, followed by
   `getEventsAfter(lastSeq)` when more events exist, in batches of at most
   `HYDRATE_CONCURRENCY` (6) invocations instead of one round trip at a time;
3. buffers live events that arrive before an invocation is hydrated, then
   merges them in `seq` order.

`seq` is assigned at the store on append, before emit, so dedupe by
`(invocationId, seq)` drops replay overlap. A TUI reload recovers running and
recent invocations this way. When the retained window no longer covers the
beginning, the panel says `history expired - showing the latest snapshot`.

The replay is batched and partly lazy (`hydrate`,
`opencode-plugin/src/tui/client.ts:390`):

- Batches of `HYDRATE_CONCURRENCY` (`:61`) invocations hydrate concurrently, so
  a cold panel with the full 50 tracked invocations costs at most 9 overlapping
  rounds instead of 50 serial ones. A batch never changes per-invocation
  ordering: each invocation applies its own events in `seq` order.
- Every landed hydration marks the invocation hydrated, merges its buffered live
  events and schedules a render through the same `scheduleNotify` coalescer the
  live path uses (`hydrateOne`, `:336`), so the panel paints progressively
  instead of once after the last round trip.
- A closed invocation that is neither the manual selection nor the default
  selection target is not replayed at all: `hydrateOne` returns after
  `ensureModel`, with no `getSnapshot` and no `getEventsAfter`. The fan-out only
  renders the selected invocation's feed plus the selector list, and the
  selector entry comes from the summary, so nothing is missing on screen. Such
  an invocation is still marked hydrated, still merges its buffered live events
  and still picks up later events, so selecting it renders its current state.
- The selection target (and every running invocation) always gets the full
  snapshot replay, including a closed invocation that is selected.

The end state equals a serial replay of every invocation; it is pinned by the
"bounded hydration" suites of
`opencode-plugin/tests/unit/tui/client.test.ts` (concurrency cap, incremental
notify, skipped replay, selected replay, serial-state equality, buffered-page
merge, dispose mid-hydration).

## Render cost

Panel-side per-frame work (plan `20261206-plugin-perf-fixes`, C7, C9, C10):

- **One render per task.** Stream events mark the client dirty and a single
  microtask delivers at most one listener notification (`scheduleNotify`,
  `opencode-plugin/src/tui/client.ts:156`), so a burst of broadcast frames
  rebuilds the panel once instead of once per frame. Listeners read `state()`
  at flush time, so a flushed panel equals sequential application; selection
  and keybind changes still notify immediately.
- **No render for off-screen work.** An event that changes neither the selected
  invocation's render nor the shared invocation list does not notify
  (`applyLive`, `client.ts:274`). Its model stays current, so switching the
  selection to such an invocation renders its latest state.
- **Cached route session.** `context.ui.router.current()` is read once and
  re-read only when an event's `opencodeSessionID` differs from the cached one
  (`sessionIDFor`, `client.ts:189`), i.e. once per route change instead of once
  per event. On the home route (no cached session) the lookup stays per event,
  which keeps auto-open correct after navigating back into a session.
- **Unchanged scroll offset means no host relayout.** `syncScroll`
  (`opencode-plugin/src/tui/panel.tsx:54`) pushes the offset only when it
  changed since the last push and remembers it per renderable, so a freshly
  mounted element is still positioned.
- **Assistant text.** Deltas go into a bounded chunk ring
  (`opencode-plugin/src/tui/model.ts:103,140,149`): an append costs O(delta),
  small deltas merge so the ring stays near 20000/64 entries, and the capped
  string is materialized once per read, so a reader observes exactly the string
  the previous implementation produced.
- **Tail scan.** `tail()` (`view.ts:128`) locates the rendered tail with
  `lastIndexOf` plus a bounded backward content scan and splits only that
  slice, instead of splitting the whole (up to 20000 character) buffer on every
  render.
- **`plain()` identity fast path.** `plain()` (`view.ts:45`) returns the input
  reference when one regex finds nothing to strip, so `<For>` keeps row
  identity for clean lines instead of re-rendering them.

Equivalence is pinned by tests: `opencode-plugin/tests/unit/tui/view.test.ts`
compares `plain()`, `tail()` and the rendered assistant lines against the
previous implementations (empty, small, 20000, over-cap, surrogate split at the
cap, trailing spaces, CRLF, escapes); `model.test.ts` pins the capped assistant
string the same way, including 25000 single-character deltas; `client.test.ts`
and `panel.test.ts` pin the notification count per burst, the selection switch
re-render, the route-session read count and the `scrollTo` skip.

## Bounds

| Bound | Value |
| --- | --- |
| Events per invocation (ring) | 200 |
| Retention for closed invocations | 15 min, then swept (unref'd timer) |
| Tracked invocations | 50, oldest closed evicted first; running ones are never evicted by count |
| Total store budget | 32 MiB (`33554432` bytes, oldest closed evicted first) |
| Text / delta / message cap | 4000 characters |
| Diff cap | `oldText` + `newText` combined <= 20000 characters |
| Title cap | 200 characters |
| Failure message cap | 1000 characters |
| Plan cap | 100 entries, 500 characters each |

Caps use surrogate-safe truncation with an explicit marker. Assistant text is
coalesced over a 75 ms window (inside the locked 50-100 ms)
(`DEFAULT_COALESCE_MS`, `opencode-plugin/src/activity/publisher.ts:36`). The
window accumulates the deltas as a list and joins them once at flush, and the
merged delta is then re-sanitized as a whole: the full merged text is stripped
and redacted first and only the redacted result is capped at the 4000-character
text cap, so one long cumulative run yields a single in-cap `assistant_chunk`
instead of a payload the host schema rejects (`flushEvent`, `:87`). The order is
required, not incidental: capping before redaction could cut a secret in half
and put its prefix on the wire.

Consecutive `tool_updated` events of the same tool call coalesce inside the same
window, last-wins: one entry per `(invocationId, toolCallId)`, a different tool
call keeps its own entry, and the buffered entries flush in FIFO arrival order
ahead of any terminal event, so the last state of every running tool call still
precedes its completion (`bufferTool`, `:190`). Only the broadcast is
coalesced - the store keeps every appended update, so a `getSnapshot` /
`getEventsAfter` replay still returns the full per-update sequence.

Consecutive identical reasoning indicators are collapsed; usage is last-wins in
the window; lifecycle, tool start/completion/failure, permission and error
events are immediate and stay in FIFO order, with the final text flushed before
any terminal event.

The 32 MiB budget is accounted with an upper-bound estimate of each event's
serialized size (`estimateWireBytes`,
`opencode-plugin/src/activity/store.ts:569`) instead of serializing every event
on append: keys, separators, numbers, booleans and `null` are exact, a printable
ASCII string is exact, and any other string is bounded by 3 bytes per UTF-16
unit (6 when JSON escapes the unit as `\uXXXX`). The exact
`Buffer.byteLength(JSON.stringify(event))` runs only once the accounted total
reaches a quarter of the budget (8 MiB) and stays in use until evictions bring
it below half of that, so the budget is enforced on real serialized bytes near
the limit and the estimate can never let it be exceeded in exact terms.

Diff counting is skipped when the text did not change. An edit tool re-sends one
cumulative diff per update, so an unchanged pair is the common case:
`countChangedLines` in the root mapper (`src/state/segments.ts:159`) and
`countLineDelta` in the run log (`opencode-plugin/src/result.ts:543`) return
0/0 without their line work once the pair is proven equal by length, a 32-bit
FNV-1a hash pre-filter and exact string equality. The hash is only a pre-filter,
so a collision costs one comparison and never hides a change; the mapper also
caps both diff sides before counting, so counting stays bounded on an oversized
cumulative diff and describes the text that is displayed.

Nothing activity-related is written to disk: no `storage.store`, no file
writes, no transcripts. `storage.memory` is used only for ephemeral UI state.
The store lives in memory in the server plugin and disappears with it.

## Security notes

### Thought content is excluded everywhere

`agent_thought_chunk` content is never read by the activity pipeline. The core
mapper (`src/vibe/activity.ts`) discards the content block and emits
`reasoning_activity { active }`; the RPC schema gives that variant exactly
`{ active }` with `additionalProperties: false`, so a payload carrying text
fails validation. There is no bypass option and no generated reasoning summary.
The plugin's progress line in `opencode-plugin/src/progress.ts` shows the fixed
neutral status `Reasoning` for the same chunk and never reads its text.

Consequence: no `agent_thought_chunk` text is displayed, logged or forwarded
anywhere in OpenCode, including the OpenCode progress status. The only UI that
still renders thought text is the pre-existing standalone Ink client's own
conversation view (`src/state/`), which predates this feature and is outside the
OpenCode activity surface.

Tests enforce this: the mapper unit tests, the RPC schema test, grep scans and
the fake-agent e2e scenario (a unique thought marker must appear in no event,
snapshot or log line).

### Two sanitization layers

1. Core mapper (`src/vibe/activity.ts`), before `onActivity`: strips
   ANSI/OSC/CSI escapes, normalizes CRLF, removes control characters, applies
   `SecretRedactor` to every string and caps it surrogate-safely. That includes
   the identifier fields the agent supplies (`sessionId`, `toolCallId`,
   `requestId`, `stopReason`, `signal`) at the same caps layer 2 uses for them.
2. Store append (`opencode-plugin/src/activity/sanitize.ts`): rebuilds the event
   from its declared fields only and runs the full pipeline on anything the
   core did not mark. An event the facade marked as layer-1 output only needs
   the caps, because both layers use the same redaction rules and the same caps
   for those fields (256 characters for the ACP `sessionId`, 200 for
   `toolCallId`, `requestId`, `stopReason` and `signal`). The marker is a
   non-enumerable symbol that only `ActivityEmitter.emit()` attaches, that a
   copy, a spread or a JSON round trip drops, and that carries a registry token
   so a look-alike property is not trusted; plugin-synthesized terminal events
   (`activity/session.ts`) are never marked and always get the full pass.

The store never holds unsanitized payloads, and a core regression still cannot
put unsanitized content on the wire: an event without the exact marker goes
through the full pipeline, the wire object is rebuilt from declared fields plus
the store's own `invocationId`, `opencodeSessionID` and `seq`, and the marker
cannot be serialized, so it never reaches a client. Both paths are pinned to
byte-identical output over a per event type x wire field adversarial corpus
(`opencode-plugin/tests/unit/sanitize.test.ts`,
`tests/unit/vibe-activity-sanitize.test.ts`,
`opencode-plugin/tests/unit/store.test.ts`). The RPC schema
(`opencode-plugin/src/rpc.ts`) is unchanged, so clients see the same events and
fields as before.

`SecretRedactor` patterns include
Bearer/Authorization headers, `key=value` secrets, `sk-` keys, 32+ hex blobs and
literal values of sensitive-looking environment variables (collected in memory
only).

### Broadcast honesty

RPC events in OpenCode 2.4.1 are broadcast to **every** client connected to the
same `opencode serve` instance. There is no per-session or per-location
scoping of `rpc.*` events; the optional `?location=` query on method calls is
routing, not authorization. The `invocationId` and `opencodeSessionID` tags are
render filters: they let the panel choose what to display, they do **not** stop
another client from receiving the event.

Safety therefore rests on content: events contain no thought text, no
credentials after redaction, and only capped, sanitized payloads. The panel
never claims that tags hide events from other clients. If another plugin on the
same instance subscribes to `rpc.opencode-acp-client.vibe-activity.activity`, it
receives the same sanitized events.

### F2 is unchanged

Vibe 3.1.2 local mode runs its own builtin tools (`file_system.read_file`,
`file_system.edit`, `file_system.bash`, ...) inside the Vibe process, under the
OS permissions of your user. The ACP path jail and the plugin's session
workspace containment constrain only ACP reverse requests; they do not sandbox
those tools. The panel is display-only and grants nothing: every
`session/request_permission` still reaches OpenCode's permission prompt with
`save: []` and at most a one-time approval. See [SECURITY.md](../SECURITY.md)
and [plugin-security.md](plugin-security.md).

### Client-side guarantees

The TUI code (`opencode-plugin/src/tui/`) imports no root `opencode-acp-client`
facade, no `child_process`/spawn/exec, and no network module; it never calls
`listen()`. It cannot spawn Vibe or touch ACP. Grep tests assert this, and the
root ESLint configuration applies the same mandate rules to the TUI sources.

## Troubleshooting

**The panel never appears.**

- The TUI entry may not have loaded. Check that `opencode-plugin/package.json`
  exports `"./tui": "./dist/tui/index.js"` and that `npm run build` in
  `opencode-plugin/` produced `dist/tui/index.js`.
- Run `/vibe-activity`. If the command is unknown, the TUI entry did not load
  at all; look for `WARN stage=read` or `stage=setup` lines for this package in
  `opencode.log`. The server plugin and the tool still work.
- Auto-open requires that the delegation's OpenCode session is the session on
  screen. On the home route, `ui.panel.open()` returns false by design; open the
  panel from the session with `/vibe-activity`.
- `options.autoOpen: false` disables auto-open; the slash command still works.

**`/vibe-activity` works but the panel is empty.** No activity event has
arrived yet, or the server-side RPC registration failed. The delegation result
is unaffected. Start a new delegation in the same session.

**The shortcut does nothing.** Another command owns that key. The panel shows
`shortcut already in use - use /vibe-activity`; the slash command, the palette
entry and `keymap.dispatch("opencode-acp-client.vibe-activity.toggle")` remain
available. Change `options.keybind` to a free key.

**Slow or missing reloads on `/mnt/c`.** Config and file watchers on `/mnt/c`
can take 5-10 s to notice changes. Start OpenCode with
`OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=true` to remove watcher latency, and
restart manually after a rebuild.

**`opencode plugin list` says "No plugins found".** In 2.4.1 this command
misreports local plugin directories even when the plugin loaded and registered
its tool. Use the headless probe in `docs/opencode-plugin-verify.sh`, not this
command.

**I closed the panel - did that cancel the delegation?** No. Closing only
releases the panel for this client. The delegation keeps running, the tool
result still arrives, and the panel can be reopened with `/vibe-activity`.

## Manual live smoke test (billable - not automated)

**WARNING: this sends a real model prompt to Mistral Vibe and consumes Vibe
usage. It is manual, explicitly authorized by the user, and is run by no
script, CI job or automated test in this repository.** All automated activity
tests use the fake ACP agent (`tests/fake-agent/`), which has no network, no
credentials and no model.

Only run it when you explicitly want a live check:

1. Complete the install in [opencode-plugin.md](opencode-plugin.md) and restart
   OpenCode.
2. In an OpenCode session in a scratch project, ask the orchestrator to
   delegate a small read-only task, for example: "Delegate to Mistral Vibe:
   read `package.json` and summarize the scripts."
3. Expected: the Vibe activity panel opens once in that session; status shows
   `running`; a tool row for the read appears with its path; the permission
   prompt comes from OpenCode (not the panel); a `Reasoning` indicator may
   appear with no reasoning text; the final summary shows the status, stop
   reason and final response.
4. While a longer delegation is running, toggle the panel closed with
   `/vibe-activity` and reopen it: closing releases only the panel and the tool
   result still arrives.
5. Confirm no `vibe-acp` process remains (`pgrep -af vibe-acp`), and that no
   thought text or key-shaped string appears in `opencode.log`.

Expected side effect: Vibe usage is charged for the prompt. If the report and the
panel disagree, the delegated result text is authoritative; the panel is a live
view and its retained history can be trimmed.

## Related documents

- [opencode-plugin.md](opencode-plugin.md) - install, tool usage, result schema,
  permissions, troubleshooting.
- [plugin-security.md](plugin-security.md) - plugin trust boundary, F2, bridge
  guarantees.
- [architecture.md](architecture.md) - component map and data flow.
- [SECURITY.md](../SECURITY.md) - security model, including the live-activity
  surface.
