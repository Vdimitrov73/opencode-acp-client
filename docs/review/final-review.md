# Final review - opencode-acp-client (T21, wave 12, plan 20261123-opencode-acp-client)

Independent final review. Reviewer implemented none of the code under review.
Date: 2026-11-23. Machine: Linux, Node v20.19.2, npm 9.2.0, 2 cores.
All commands were run from the repository root on the committed `main` tree
(HEAD 1faafea at review time).

## 1. Gate suite results (run serially, in order)

| # | Gate | Command | Exit | Duration (wall) | Counts |
|---|------|---------|------|-----------------|--------|
| 1 | build | `npm run build` | 0 | 15.5 s | tsc -p tsconfig.build.json, clean emit to dist/ |
| 2 | typecheck | `npm run typecheck` | 0 | 17.3 s | tsc --noEmit, strict, zero errors |
| 3 | lint | `npm run lint` | 0 | 19.6 s | eslint ., zero problems (includes mandate rules) |
| 4 | unit | `npm run unit` | 0 | 63.1 s | 13 files, 221 tests passed, 0 skipped/failed |
| 5 | integration | `npm run integration` | 0 | 60.9 s | 5 files, 37 tests passed, 0 skipped/failed |
| 6 | mandate audit | `npm run audit:mandate` | 0 | 1.5 s | "mandate audit clean: 89 file(s), 581096 bytes scanned; dependency allowlist, ESM, engines.node >= 20 and package-lock.json verified" |
| 7 | real --check | `node dist/cli/main.js --check` | 0 | 6.8 s | see below |
| 8 | help | `node dist/cli/main.js --help` | 0 | 1.9 s | usage text printed, exit 0 |

`--check` against the real harness (vibe-acp 3.1.2 discovered at
`/home/vlad/.local/bin/vibe-acp`, source `known-location`; note: not on this
shell's PATH, found via known-location fallback):

```
platform: linux
project: /mnt/c/Users/Administrator/Claude_Code/opencode-acp-client
executable: /home/vlad/.local/bin/vibe-acp
discoverySource: known-location
protocolVersion: 1
agentInfo.name: @mistralai/mistral-vibe
agentInfo.version: 3.1.2
agentInfo.title: Mistral Vibe
agentCapabilities: {"loadSession":true,"promptCapabilities":{"image":true,"audio":false,"embeddedContext":true},"sessionCapabilities":{"list":{},"fork":{},"close":{}}}
clientCapabilities: {"fs":{"readTextFile":true,"writeTextFile":true},"terminal":true}
supportedFeatures: prompt.embeddedContext, prompt.image, session.close, session.list, session.load
authMethods: browser-auth (reported only; --check does not authenticate)
result: ok
```

This matches `docs/research/vibe-check-output.md` (T19 transcript). Not-installed
path re-verified during this review: `node dist/cli/main.js --check --vibe-acp
/nonexistent/vibe-acp` exits 1 with the official install instruction
(`uv tool install mistral-vibe`), no crash, no credential material.

Unit test files (13): process 26, tui-shell 13, tui-conversation 19, session 13,
acp-terminal 3, acp-client 5, permissions 38, state 51, config 10, logging 9,
acp-path-guard 11, cli-args 17, core 6 = 221.
Integration files (5): acp 8, permissions 4, cli 4, e2e + session = 37 total.
Vitest reported no skipped or todo tests in either suite.

## 2. Security verification (grep + code review over src/, tests/, scripts/, bin/)

| Check | Pattern(s) | Result |
|---|---|---|
| (a) No direct Mistral API calls | `api.mistral.ai`, `mistral.ai/v1`, `@mistralai` in src/ | ZERO. Only hit in tree is the audit pattern definition itself in `scripts/audit-mandate.mjs:35`. Enforced by dependency allowlist + eslint `no-restricted-imports` (`eslint.config.mjs:55,85,103`) + `audit:mandate` (clean, exit 0) |
| (b) No credential access | `.vibe`, `keyring`, `keytar`, `libsecret`, `MISTRAL_API_KEY` in src/ | ZERO reads. Only src hits are the refusal guard in `src/config/paths.ts:142-154` (throws if the config tree would resolve inside `<home>/.vibe`). Hits in tests/ are decoy fixtures annotated `audit-mandate:allow` (e.g. `tests/unit/config.test.ts:228`, `tests/integration/e2e.test.ts:698-703`) that prove the file is never opened: `config.test.ts:236` asserts `openedPaths.some(p => p.includes(".vibe"))` is false |
| (c) No shell-string spawning | `exec(`, `execSync`, `execFile`, `spawnSync` in src/ | ZERO child_process exec-family calls. The only `exec(` matches are regex `.exec()` in `src/process/stderr.ts:32,37`. All spawns are `spawn(exe, argvArray, { shell: false })`: `src/process/manager.ts:123-130`, `src/acp/terminal.ts:140-145`, `src/process/kill.ts:41-44,110-113` (taskkill argv array, win32 only) |
| (d) No network server | `node:http`, `node:https`, `node:net`, `node:tls`, `.listen(`, `createServer`, `WebSocket` in src/ | ZERO |
| (e) fs path jail with symlink handling | `src/acp/path-guard.ts` | PRESENT and correct: roots realpath-resolved at startup (49-70); every request re-validated at use time (135-165); lexical containment then `realpath` containment; symlink escaping the root rejected with -32602 (158-160); missing write targets checked via real parent so symlinked parents are caught (172-181); case-folded compare on win32/darwin (65-69, 77-85); NUL/relative rejected (140-142). Unit tests `tests/unit/acp-path-guard.test.ts` (11) incl. symlink escape; integration `acp.test.ts` "denies absolute, traversal and symlink-escape reads" |
| (f) Permission manager fail-closed, never auto-approve dangerous | `src/permissions/policy.ts`, `manager.ts` | CONFIRMED: `DANGEROUS_TOOL_KINDS` = execute/edit/write/delete/move (28-34); session/permanent grants classified dangerous by prefix + `kind` witness (56-71); default mode ask; no-listener -> immediate deny; timeout -> `cancelled` (deny). Tests exist: `tests/unit/permissions.test.ts` (38) incl. "fails closed when no interactive listener is registered" (275), "does not let defaultMode allow bypass the missing listener" (295), "waits for an explicit answer for an execute request even with defaultMode allow" (325), "denies a dangerous request immediately when no listener exists, whatever the mode" (372); integration `permissions.test.ts` (4) incl. "fails closed with no listener even when the policy says allow" |
| (g) --check sends no prompt | `tests/integration/cli.test.ts`, `e2e.test.ts` | CONFIRMED: `cli.test.ts:94` asserts the fake agent's `FAKE_AGENT_LOG` request methods do not contain `session/prompt` (and no `session/new`); `e2e.test.ts:722` same assertion for the --check flow; contrast `e2e.test.ts:383` proves the log does record `session/prompt` in the interactive flow (exactly 1), so the assertion is not vacuous. Real-run evidence: `docs/research/vibe-check-output.md` + this review's live `--check` (handshake only). `src/cli/check.ts` contains no session/new or session/prompt call |
| (h) Logs never to stdout | `src/logging/logger.ts`, `tests/unit/logging.test.ts` | CONFIRMED: FileLogger holds no reference to fd 1 (`logger.ts:5`); test "writes to the log file only and never to stdout or stderr" spies on `process.stdout.write`/`stderr.write` and asserts zero calls (`logging.test.ts:81-107`); redaction test with decoy credential `logging.test.ts:243+`; rotation 1 MiB, mode 0600 |
| No conversation DB | `sqlite`, `leveldb`, `localStorage`, `nedb`, `lowdb` in src/ | ZERO; persistence left to vibe (`src/session/manager.ts` has no storage layer) |

Additional observations:
- `process.stdout.write` exists only in the CLI's own user-facing output paths
  (`src/cli/main.ts:47,51`, `src/cli/check.ts:311`, `src/tui/shell/plain.ts:44`),
  never on the child's stdio; ACP framing uses the child's pipes only
  (`src/acp/client.ts:269-272`). Stderr of the child is captured to a 64 KiB
  ring buffer + log (`src/process/stderr.ts`), never parsed as protocol.
- Child environment is an allowlist (`src/process/env.ts`); `MISTRAL_API_KEY`
  is not on it; terminal children additionally drop `*KEY*|*TOKEN*|*SECRET*|...`
  names. Unit test "keeps parent secrets out of the child environment while
  passing HOME" (`tests/unit/process.test.ts`).

## 3. Correctness spot-checks (code read, not re-run)

- Capability advertisement exactness: `buildAdvertisedCapabilities`
  (`src/acp/client.ts:659-675`) advertises `fs.readTextFile`+`fs.writeTextFile`
  and `terminal: true` only when handlers exist; `elicitation.form` only if an
  elicitation handler is supplied (none is); `plan` never advertised. Matches
  the live `--check` output above byte-for-byte. Integration test "completes
  initialize and streams a prompt with the exact advertised capabilities"
  (`tests/integration/acp.test.ts`).
- Protocol v1 only: client sends `protocolVersion: acp.PROTOCOL_VERSION`
  (=1) and closes with `ProtocolError` on any non-1 answer
  (`src/acp/client.ts:282-302`). Live run answered 1.
- Session gating on agent capabilities: `list`/`load`/`close` check
  `client.supports(...)` against the negotiated ledger and throw
  `CapabilityError` otherwise (`src/session/manager.ts:280,303,351,479-481`);
  integration test "records an agent without session capabilities as
  unsupported" (`acp.test.ts`).
- State store never throws on unknown updates: `applyUpdate` wraps the reducer
  in try/catch (`src/state/store.ts:99,120,147,180`), reducer has a total
  `default` branch recording `unknownUpdates` (`src/state/reducer.ts:531,988`);
  tests "records an unknown update...", "records malformed updates in
  state.errors without throwing" (`tests/unit/state.test.ts:342-387`).
- Process shutdown ladder + orphan guards: stdin EOF -> group SIGTERM -> group
  SIGKILL with bounded waits, memoized (`src/process/handle.ts:299-346`);
  posix `detached: true` + `kill(-pid)` (`manager.ts:131-132`,
  `kill.ts:72,86`); win32 `taskkill /pid <pid> /T /F` argv array (`kill.ts:41`);
  SIGINT/SIGTERM/SIGHUP handlers + `killAllSync` on exit (`manager.ts:198-264`);
  integration "client crash leaves no orphaned agent" SIGKILLs the client and
  asserts the child exits (`tests/integration/e2e.test.ts:598-636`). Note:
  `manager.ts:235-236` documents that PR_SET_PDEATHSIG was deliberately not
  used (native addons out of scope); the layered signal-handler guarantee is
  implemented instead - acceptable, and honestly documented.
- Session cwd: `resolveProjectDir` realpaths the project dir before
  `session/new` (`src/session/manager.ts:143-161`); one prompt at a time
  (`PromptInFlightError`, line 153).

## 4. DoD checklist: 15 plan acceptance_criteria mapped to evidence

| # | Criterion (plan.yaml lines 26-40) | Verdict | Evidence |
|---|---|---|---|
| 1 | Standalone TUI binary/CLI `opencode-acp-client [projectDir]` | PASS | `package.json` bin -> `dist/cli/main.js` (shebang present, HEAD 1faafea); `bin/opencode-acp-client.js` launcher (exit 3 if dist missing); `--help` exit 0 this review |
| 2 | Cross-platform discovery + start of vibe-acp, configurable path, default `vibe-acp` | PASS | `src/process/discovery.ts` (config -> PATH -> known locations), `manager.ts:106-138`; live `--check` found `/home/vlad/.local/bin/vibe-acp` via known-location; `--vibe-acp` override verified exit 1 w/ instruction; env override `OPENCODE_ACP_CLIENT_VIBE_ACP` (`src/cli/args.ts`) |
| 3 | initialize handshake; negotiated version + capabilities recorded/displayed | PASS | live `--check`: protocolVersion 1, agentInfo @mistralai/mistral-vibe 3.1.2, full capability JSON; `src/acp/client.ts:282-312` ledger; `acp.test.ts` init test |
| 4 | Session created with absolute project dir as cwd | PASS | `src/session/manager.ts:143-190` realpath cwd; e2e session/new assertions (`tests/integration/e2e.test.ts`, session.test.ts) |
| 5 | A prompt can be sent and accepted by the agent | PASS (fake agent) / GAP (real vibe) | `SessionManager.prompt` (`manager.ts:191-254`); `e2e.test.ts:383` exactly one `session/prompt` in FAKE_AGENT_LOG. Not run against real vibe-acp - see gaps |
| 6 | Incremental streaming into UI (text/reasoning/tool calls/diffs/status/stop reasons) | PASS | `src/state/reducer.ts` all 19 variants + default; `state.test.ts` (51 tests); `e2e.test.ts` "streams a full turn into the store"; TUI `tui-conversation.test.tsx` (19) |
| 7 | Tool activity and progress displayed | PASS | `ToolCallSegment` status/progress/locations (`src/core/state.ts`), `ToolCallView.tsx`; unit + integration coverage |
| 8 | Interactive permission handling; default ask; never auto-approve dangerous | PASS | `src/permissions/policy.ts` + `manager.ts`; 38 unit tests incl. allow-mode dangerous-block cases; 4 integration tests; `PermissionPrompt.tsx` |
| 9 | Cancellation mid-prompt | PASS | `session/cancel` (`manager.ts:255-280`), 5 s settle, pending permissions -> cancelled; e2e cancel scenario; permissions integration "denies pending permissions on cancel" |
| 10 | Agent errors and unknown/future updates handled without crashing | PASS | reducer default + store try/catch; `state.test.ts:342-387`; `acp.test.ts` crash + unknown-update tests; typed JSON-RPC error mapping (`src/core/errors.ts`) |
| 11 | Clean shutdown, no orphans, stderr captured, ACP stdout unpolluted | PASS | ladder in `handle.ts`; e2e client-crash SIGKILL orphan test (`e2e.test.ts:598-636`); `stderr.ts` ring buffer; process unit tests (26) incl. SIGKILL fallback + no-orphan |
| 12 | `~/.vibe` used as-is, never read/copied; unauth state -> official setup instruction | PASS | `config/paths.ts:147-162` guard; decoy tests `config.test.ts:222-236`, `logging.test.ts:243`, `e2e.test.ts:698-703`; `-32000` -> `AuthError` with setup hint; `acp.test.ts` auth-error test |
| 13 | No direct Mistral API calls anywhere (grep-verifiable) | PASS | grep zero in src/ (section 2a); `audit:mandate` exit 0 (89 files scanned); eslint restricted imports; dependency allowlist in `scripts/audit-mandate.mjs:68-88` |
| 14 | Automated tests pass: unit for all components + integration vs fake agent | PASS | 221 unit + 37 integration, all pass, 0 skips (section 1) |
| 15 | Docs deliverables exist and explain install/usage | PASS (1 nit) | README.md, docs/architecture.md, docs/acp-compatibility.md, docs/development.md, docs/troubleshooting.md, SECURITY.md, AGENTS.md all present and consistent with package.json scripts. Nit: README lines 63-67/211 still claim the dist shebang is missing; HEAD 1faafea restored it (`head -1 dist/cli/main.js` = `#!/usr/bin/env node`) |

## 5. Honest gap list

1. No live model prompt against the real vibe-acp was run. It requires explicit
   user authorization (plan blocker, still not granted) and is billable. All
   prompt-flow evidence comes from the deterministic fake agent.
2. No full interactive TUI session against real vibe-acp either; the real
   harness was exercised only through `--check` (initialize handshake, exit 0,
   protocolVersion 1, v3.1.2). Handshake-level compatibility is verified; a
   multi-turn real session is not.
3. Windows and macOS were not executed on those hosts. Code paths (taskkill
   tree kill, case-folded path compare, platform config dirs) are reviewed and
   unit-tested with simulated platform values only.
4. Test durations on this 2-core machine: unit ~63 s wall, integration ~61 s
   wall. Acceptable, but CI should expect ~2 min for `npm test` here.
5. No skipped tests (vitest: 221/221 and 37/37 passed, 0 todo/skip).
6. README stale limitation: the missing-shebang note (README.md:63-67, 211)
   no longer applies after commit 1faafea; docs nit only, no functional impact.
7. Path jail is path-based: hard links inside the project are not blocked
   (documented in SECURITY.md "Known limitations").
8. The agent process itself is not sandboxed; the jail constrains only
   requests routed through ACP fs/terminal handlers (documented).
9. No independent third-party security audit has been performed.
10. vibe-acp is not on this shell's PATH; discovery relies on the known-location
    fallback (`~/.local/bin`). On a normal user install with `~/.local/bin` on
    PATH, source `path` applies. Behavior verified either way.

## 6. Overall verdict

READY WITH GAPS.

All 7 gates pass (build, typecheck, lint, 221 unit, 37 integration,
audit:mandate, real `--check` exit 0 against vibe-acp 3.1.2, `--help`). All 15
plan acceptance criteria map to PASS with concrete evidence, except criterion 5
which is PASS against the fake agent and unverified against the real harness
(gap 1/2). All eight security checks (a-h) verified by grep + code review + tests.
The gaps are honest and mostly authorization- or platform-bound, not defects:
no live model prompt, no real-harness TUI session, no win/mac execution, one
stale README note. None blocks merging the current work.
