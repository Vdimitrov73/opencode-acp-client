# Debug report 20261124: Windows TUI symptoms (plan 20261124-win-tui-debug)
> **Historical and obsolete (2026-12-12):** the standalone Ink TUI this report
> debugged was removed (R19) together with its `tuiMode` renderer selection
> and tests. Retained as a record of the Windows console/VT-capability
> analysis; file and test references below no longer exist in the tree.

Scope: UI/state layer only. ACP transport (`src/acp/client.ts` protocol
handling, `src/process`) was inspected for a reproducible transport bug and
none was found; `--check` passing on both platforms is consistent with that.

Repro tests added (all under `tests/unit/`, run with `npm run unit`):

- `tests/unit/debug-20261124-state.test.ts` - 3 FAILING (symptom A), 1 passing
  contrast test.
- `tests/unit/debug-20261124-session.test.ts` - 1 PASSING (question 2 evidence:
  exactly-once application holds).
- `tests/unit/debug-20261124-tui.test.tsx` - 2 FAILING (questions 3 and 4),
  4 PASSING (guards for questions 3, 5, 6).

Baseline before this change: 221 tests passed. After: 227 passed, 5 failed -
all 5 failures are the new repro tests failing for the documented reason; no
existing test changed behavior.

## Symptom A: duplicated "notice [info] Context usage" lines (both platforms)

ROOT CAUSE (high confidence): the reducer appends a permanent notice segment
per usage notification and never records the ephemeral usage status.

- `src/state/reducer.ts:798-819` `applyUsage` (case `usage_update` at
  957-958) builds a notice and calls `appendNotice`, which appends a NEW
  segment with a fresh id `notice:${sequence}` (reducer.ts:273-288). Case
  `notice` (959-964) does the same. Nothing replaces or removes prior usage
  notices, so N usage notifications render N identical lines.
- `applyUsage` never writes `state.usage` (`src/core/state.ts:188`); the only
  writer is `finishTurnState` (reducer.ts:1080-1081), and
  `src/session/manager.ts:428` calls `store.finishTurn(stopReason)` WITHOUT
  the `usage` from PromptResponse. So `ViewState.usage` is always null in
  production and the docs' contract "usage_update: implemented: records
  usage" (docs/acp-compatibility.md:61) is not implemented.
- vibe 3.1.2 emits usage more than once per turn (docs/research/
  vibe-harness.md:268-269: `_send_usage_update` at agent.py:564, 733, 769,
  869, 890, plus `usage` on PromptResponse), and may pair a `usage_update`
  with an equivalent `notice`; with append-always semantics each repeat with
  the same `used` value produces an adjacent identical pair - exactly the
  reported "duplicated before and after the assistant reply".

Intended semantics (proposed): `usage_update` updates `ViewState.usage` and
keeps at most ONE replaceable usage notice/status line (replace-in-place,
like `upsertSegment` does for text chunks, src/state/segments.ts:21-32);
generic `notice` events may stay append-only (they are distinct events).

Failing repro: `debug-20261124-state.test.ts` - "one usage_update plus one
notice ... render as ONE usage line" (got 2), "repeated usage_update ...
replace ... instead of appending" (got 5 for 5 updates), "a single
usage_update records state.usage" (got null).

## Question 2: duplicate event subscriptions - NOT REPRODUCED (no bug)

- `AcpClient.onUpdate` is registered exactly once, in the SessionManager
  constructor (`src/session/manager.ts:120-122`); the only caller of
  `store.applyUpdate` is `routeUpdate` (`src/session/manager.ts:475`).
  `src/app.ts` and `src/cli/app-root.tsx` never subscribe to client updates;
  `store.applyNotification` has no production caller (only tests), and the
  wildcard handler in `src/acp/client.ts:458-468` only logs. So there is no
  double-apply path.
- Passing end-to-end proof: `debug-20261124-session.test.ts` drives a real
  in-process NDJSON wire (agent sends one `notice` + one `usage_update`
  during `session/prompt`): store receives exactly 2 notice segments and
  exactly 3 commits (2 updates + finishTurn), proving exactly-once.

## Symptom B: win32-only repeated full frames + mangled input

Two distinct mechanisms, both in the render/input layer:

B1. No win32/ANSI guard; redraw relies on VT erase sequences (high
confidence for the mechanism, medium-high that conhost VT is the trigger on
the reporter's host).

- `TUI_RENDER_OPTIONS` (src/tui/types.ts:158-161) sets only
  `incrementalRendering: true, exitOnCtrlC: false`; no alternate screen, no
  platform check. The only render-mode gate is `isTTY`
  (src/app.ts:228, src/tui/shell/plain.ts:21-23). No file in `src/tui` or
  `src/app.ts` reads `process.platform`, `TERM`, `WT_SESSION` or `ANSICON`.
- ink 6.8 redraws by writing `ansiEscapes.eraseLines(...)` / `cursorUp(...)`
  (node_modules/ink/build/log-update.js, used via ink.js:141 with
  `incremental: options.incrementalRendering`). A win32 conhost without
  ENABLE_VIRTUAL_TERMINAL_PROCESSING does not honor those sequences, so every
  changed frame is appended below the previous one: repeated header/status
  frames and overlapping input fragments - the reported transcript.
- Failing repro: `debug-20261124-tui.test.tsx` "on a VT-less console a header
  change must not append a second full header frame" renders with the
  production options (debug:false, incrementalRendering:true), changes the
  header, strips CSI/OSC (simulating a VT-less console) and finds the header
  twice in the visible bytes (expected 1).
- Proposed guard (for the fix task): on win32, detect ANSI/VT support
  (WT_SESSION / TERM / ANSICON / Windows Terminal, or a runtime probe) and
  fall back to the plain line mode (`src/tui/shell/plain.ts`) or alternate
  screen when unsupported.

B2. Ctrl+Enter is unreachable on legacy win32 conhost (high confidence).

- ink parses a bare `"\r"` as `name: 'return', ctrl: false`
  (node_modules/ink/build/parse-keypress.js:412-416); only the Kitty CSI-u
  sequence (`ESC[13;5u`) sets ctrl+return. Legacy conhost sends Ctrl+Enter as
  plain `\r`, so the send branch `key.ctrl && (key.return || input === 's')`
  (src/tui/shell/InputBox.tsx:72) never fires and the key falls into the
  newline branch (InputBox.tsx:89-94). No double-fire (each branch returns),
  but on win32 the user cannot send with Ctrl+Enter and the draft grows
  instead - consistent with the mangled input transcript.
- Failing repro: `debug-20261124-tui.test.tsx` "win32 conhost Ctrl+Enter
  (bare \\r ...) must send exactly once and insert no newline" times out
  waiting for submit (today: newline inserted, no submit). Passing contrast:
  the Kitty sequence sends exactly once with no newline.
- Passing evidence that input is NOT double-delivered in ink 6.8: "on a
  simulated win32 platform each key event is delivered exactly once" (typed
  "ab" + Ctrl+S submits "ab", not "aabb"). ink 6 uses a single 'readable'
  listener (node_modules/ink/build/components/App.js:105-108).

B3. Both useInput hooks active at once - NOT REPRODUCED (guarded).

- `ShellApp` passes `active={!hasPermission}` to InputBox (App.tsx:87-93)
  and PermissionPrompt activates its useInput only while a request is pending
  (PermissionPrompt.tsx:57); both derive from the same PermissionManager event
  in the same synchronous emit, so they cannot be simultaneously active.
  Passing test: "while a permission is pending the editor stays inactive".
  Note: `ViewState.permissions` is never populated by the reducer (only the
  initial `[]` at reducer.ts:81), so App.tsx:63's `view.permissions.length`
  term is dead - harmless today, worth removing or wiring in the fix.

## Symptom C / question 5: status bar repeats

NOT A SEPARATE BUG on WSL. `Conversation` renders finalized entries through
Ink `<Static>` exactly once (src/tui/conversation/Conversation.tsx:59-68) and
only the live tail re-renders; ink's log-update skips byte-identical frames
(`hasChanges`, log-update.js), and there is no `console.log`/`console.*`
anywhere in `src/` (grep verified). Repeated status-bar/header lines in a
captured win32 transcript are the B1 mechanism (erase sequences not honored
-> frames appended); on WSL only symptom A appears, matching the report.

## Question 6: resize - NOT A BUG (verified)

- App.tsx:49-59 subscribes `stdout.on("resize")` once per stdout and removes
  the listener in the effect cleanup; Header/StatusBar truncate via
  `truncateMiddle` with the current width.
- Passing test: "re-truncates on resize and removes the listener on unmount"
  (frame lines <= 40 after resize to 40 columns; `listenerCount("resize")` is
  0 after unmount and does not grow after remount).

## Root causes ranked by confidence

1. HIGH - reducer.ts:798-819/957-964: usage_update/notice append permanent
   segments, state.usage never set -> duplicate "Context usage" lines on all
   platforms (symptom A). Repro: 3 failing tests in debug-20261124-state.
2. HIGH - InputBox.tsx:72 send branch unreachable for Ctrl+Enter on legacy
   win32 conhost (bare "\r", ink parse-keypress.js:412-416) -> newline
   instead of send. Repro: 1 failing test in debug-20261124-tui.
3. MEDIUM-HIGH - no win32/VT detection (app.ts:228, types.ts:158-161); ink
   eraseLines/cursorUp redraw degrades to appended full frames on conhost
   without VT processing -> repeated header/status, mangled input (symptom
   B). Repro: 1 failing test simulating a VT-less console.
4. RULED OUT - double subscription / double-apply of session/update
   (manager.ts:120,475 only; passing exactly-once test); both-useInput-active
   race (App.tsx:87-93 + PermissionPrompt.tsx:57; passing test); resize
   listener leak (App.tsx:49-59; passing test); console.* output in src
   (grep: none); `<Static>` misuse (Conversation.tsx:59 uses it correctly).

## Notes for the fix task

- usage_update should set `ViewState.usage` and upsert a single usage notice
  (stable id, e.g. `notice:usage`) instead of appending per sequence;
  manager.ts:428 should also pass PromptResponse `usage` to finishTurn.
- On win32 without VT/ANSI indicators, start the plain renderer
  (plain.ts) or use alternate screen; consider probing Kitty keyboard
  support and, when absent, making Ctrl+S the documented send key.
- Do not treat a bare "\r" as send unconditionally (it is also Enter); the
  win32 fix needs a platform/kitty capability signal.

## Resolution

Fixed in two commits; the plan report above is left as written.

F1 - symptom A (duplicate "Context usage" lines, all platforms), commit
`6d7f66c` "fix(state): keep one ephemeral usage status instead of appending
notices":

- `src/state/reducer.ts`: `usage_update` and a notice titled `Context usage`
  upsert the single replaceable `usage:current` segment and set
  `ViewState.usage`; other notices stay append-only.
- `src/core/state.ts`: `UsageStatus` (turn totals or context occupancy).
- `src/session/manager.ts`: the prompt-response `usage` is passed into
  `finishTurn`, so final token totals are recorded.
- Evidence: the three formerly failing `tests/unit/debug-20261124-state.test.ts`
  cases pass; that file keeps the original single-usage contrast test, and
  `tests/unit/debug-20261124-session.test.ts` adds a session-level case proving
  the prompt-response usage reaches `finishTurn`.

F2 - symptom B (win32 repeated frames and mangled input), commit `06a4634`
"fix(tui): platform-aware send key and VT-less console fallback (F2)":

- B1 (erase sequences ignored): `detectAnsiSupport` in
  `src/tui/shell/plain.ts:48-58` and `selectRenderMode` in `src/app.ts:58-67`
  start ink only on a console that honours ANSI redraws; otherwise the plain
  line renderer runs. Forcing `tuiMode: "ink"` logs a warning and proceeds.
- B2 (Ctrl+Enter unreachable on legacy conhost): `src/tui/shell/InputBox.tsx`
  keeps Ctrl+S as the send key on every platform and Ctrl+Enter for terminals
  that report the Kitty CSI-u sequence; Enter is newline-only. Placeholder and
  status-bar hints follow `sendKeyName` (`src/tui/types.ts:106-123`).
- B3 (dead `ViewState.permissions` term): removed from `src/tui/shell/App.tsx`;
  pending permissions come from the manager subscription.
- Config: optional `tuiMode: auto | ink | plain` in `src/config/schema.ts`,
  re-attached by `toAppConfig` after the strict core schema.
- Docs: README keybindings, `docs/troubleshooting.md` Windows notes,
  `docs/architecture.md` renderer/config sections, `docs/development.md`
  shebang caveat (`1faafea` restored the shebang).

Gate results after both fixes (serial, in this container, linux):

| Gate | Result |
| --- | --- |
| `npm run build` | exit 0 |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `npm run unit` | 16 files, 242 tests passed |
| `npm run integration` | 5 files, 37 tests passed |
| `npm run audit:mandate` | exit 0 |
| `node dist/cli/main.js --check` | exit 0; protocol 1, agent 3.1.2, ok |

Remaining limitation: no physical win32 host was available in this environment.
The win32 paths are verified only by unit tests that simulate the platform
(`process.platform` / env signals for `detectAnsiSupport` and `sendKeyName`, and
stripped-CSI byte assertions for the VT-less console frame test). A run on a
real `conhost.exe` and on Windows Terminal is still outstanding.
