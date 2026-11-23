# Independent Critic Review 1 - plan 20261123-opencode-acp-client

- reviewer role: independent critic (gem-reviewer), read-only on plan
- target: docs/plan/20261123-opencode-acp-client/plan.yaml (revision 1, status pending)
- mode: critic, scope full (risk signals: architecture, security_sensitive)
- date: 2026-11-23

## Verdict

critic_verdict: **revise**
overall status: needs_revision, verdict: blocking (two structural dependency-graph
defects would break or deadlock wave-based execution if the plan is run as written)

The plan faithfully carries the hard architectural mandate (pure ACP client, vibe-acp
subprocess over stdio, official @agentclientprotocol/sdk client(), no own agent loop,
no direct Mistral API calls, no credential access, no Vibe-tool reproduction) and the
security/test posture is mostly strong. However, the wave/dependency graph has real
defects (same-wave dependencies, missing depends_on edges), the fake-agent hard gate
is not wired into T19, and build-time enforcement of the "no Mistral API" rule exists
only as a final-review grep.

## Findings (severity, concrete fix)

### F1 - HIGH - T16 depends_on omits T09, T13, T17 while its description wires them
T16 (wave 9) says it launches the TUI "wired to process manager + ACP client + session
+ state + TUI" and takes the executable path from config, but depends_on is only
[T10, T12, T14, T15]. T09 (process manager), T13 (permission manager, which must be
registered as the session/permission_request handler) and T17 (config: executable
path; logging) are not declared. T17 is in the SAME wave 9, so under parallel
within-wave execution T16 can start before src/config and src/logging exist.
Fix: move T17 to wave 8 (it only depends on T07) or earlier, and set
T16.depends_on = [T09, T10, T12, T13, T14, T15, T17].

### F2 - HIGH - Same-wave dependency T21 -> T20 (wave 11)
T21 depends_on includes T20, but both are wave 11. A depends_on edge inside one wave
contradicts the "max 2 parallel tasks per wave" model: either the orchestrator
serializes them (wave decomposition is then wrong) or it deadlocks/ignores the edge.
Fix: move T21 to wave 12 with depends_on [T18, T19, T20], or drop T20 from T21's
depends_on if the final review may read pre-final docs.

### F3 - MEDIUM - Fake-agent hard gate not enforced on T19
Decision: "T08 fake agent is a hard gate: no real Vibe prompt session until T18
passes." T19 (real vibe-acp --check) is wave 10, depends only on T16, so it can run
concurrently with / before T18 passes. --check sends no prompt and creates no session,
so the letter of the decision is not violated, but criterion "fake agent gates real
Vibe usage" is only soft-enforced.
Fix: add T18 to T19.depends_on (cheap, removes ambiguity), or write an explicit
carve-out in decisions: "initialize-only --check (no session/new, no prompt) is
allowed before T18; any session/prompt requires T18 green."

### F4 - MEDIUM - "No direct Mistral API / no own agent loop" enforced only at final review
T21 greps at the end, but nothing prevents an implementer from adding @mistralai/sdk
or a fetch to api.mistral.ai mid-build; nothing in T07's constraints forbids LLM
deps or network. T08/T09/T10/T17 have good local constraints but T07 (which owns
package.json and the dependency list) does not.
Fix: in T07 add a dependency allowlist + eslint no-restricted-imports / no-restricted-
globals banning @mistralai/*, api.mistral.ai, and raw LLM SDKs; add a
`npm run audit:mandate` script (grep for mistral endpoints, ~/.vibe reads, shell-
string spawn) run by T07 and re-run by T21; commit package-lock.json.

### F5 - MEDIUM - Windows process-group kill mechanism unspecified and untested
T09 requires "process-group kill on posix" and flags "Windows vs posix" as a risk, but
no mechanism is named for Windows (taskkill /pid <pid> /T /F or a Job object) and no
task tests win/mac at all; T09's critic signal says "code must still be correct for
win/mac" but everything runs on this linux machine and there is no CI task anywhere in
the plan.
Fix: name the Windows kill mechanism in T09 acceptance; add a CI task (GitHub Actions
matrix: ubuntu/windows/macos running build+typecheck+lint+unit+integration with the
fake agent) or at minimum a documented manual win/mac verification checklist in T21.

### F6 - MEDIUM - Client-crash orphan protection not covered (only agent crash is)
T18's crash scenario covers the AGENT crashing (client detects, no orphans). The
reverse - the client/TUI crashing or being SIGKILLed - is not covered; a killed parent
can leave vibe-acp running unless the child has a parent-death signal (prctl
PR_SET_PDEATHSIG on linux, Job object on Windows) or the OS reaps it.
Fix: in T09 add parent-death wiring (PDEATHSIG on posix, Job-with-kill-on-close on
Windows) plus explicit handlers for SIGINT/SIGTERM/SIGHUP/uncaughtException that
invoke graceful shutdown; add a T18 scenario "client process killed -> zero orphan
vibe-acp/fake-agent processes".

### F7 - MEDIUM - vibe-acp TTY/stdio behavior not in the research mandate
T01 lists args/env/auth/config/cwd but not whether vibe-acp requires a TTY, writes
progress or ANSI bytes to stdout outside ACP framing, or buffers differently when
stdout is a pipe. If it does, T10's stdout purity and framing break in production.
Fix: add to T01's report list: "TTY requirements, behavior when stdio is piped (not a
TTY), any non-ACP bytes on stdout/stderr, buffering"; in T10 make the transport
defensively skip/log non-framed bytes instead of crashing.

### F8 - LOW/MEDIUM - T14 header "connection status" has no declared data source
T14 renders connection status in the header but depends only on [T11, T13]; T11 is
session-notification state only. Process/handshake status lives in T09/T10.
Fix: either add T10 (or a small app-status module) to T14.depends_on, or define the
connection-status source in the T05 contract.

### F9 - LOW/MEDIUM - AC item 3 "negotiated protocol version + capabilities recorded/displayed": the "displayed in UI" half is unassigned
T16 --check prints them; no task puts them in the TUI. Fix: assign to T14 header (see
F8) or amend AC item 3 to "recorded (and printed by --check)".

### F10 - LOW - Agent->client `authenticate` request path unassigned on the client side
T08 fakes an auth-required path, and AC item 12 requires instructing official Vibe
CLI setup when unauthenticated, but no task implements the client's response to an
agent `authenticate` request / auth-required error (must NOT implement OAuth or touch
credentials; just surface the setup instruction).
Fix: add to T10: handle authenticate request by returning the configured "use Vibe
CLI" path / surfacing the instruction in T14/T16.

### F11 - LOW - T02 should verify the npm package itself, not only the GitHub repo
Assumption says "@agentclientprotocol/sdk is published on npm with the modern
client() API (verified by T02/T07)", but T02's description only names the GitHub repo
and spec site. Fix: T02 acceptance += `npm view @agentclientprotocol/sdk` output
(recorded), exact exported symbol for client() checked in the published dist, and a
pinned version + upgrade policy (lockfile, re-run --check after SDK upgrades; ACP v2
tolerance must not force a version).

### F12 - LOW - Session resumption semantics under-researched
T12 gates load/list/close on advertised capabilities (good) and forbids a local DB
(good), but T01 does not research Vibe-side session persistence/resume semantics
(sessionId reuse after client restart, what vibe-acp expects).
Fix: add "session persistence/resume semantics, sessionId handling across client
restarts" to T01's report list.

### F13 - LOW - Ambiguous file ownership: src/app.ts and T13's registration point
T14 says src/app.ts "may live here or in T16"; T13's acceptance requires registering
the permission handler "in the ACP client", which risks a wave-7 edit to T10-owned
src/acp. Fix: T05 must pin src/app.ts ownership and declare the wiring point for the
permission handler (src/app.ts or src/cli), so no cross-wave edits to another task's
directory occur.

### F14 - LOW - projectDir validation missing
T16 resolves projectDir to absolute but no task checks it exists and is a directory
(or what happens if a file is passed). Fix: add validation + error message in T16.

### F15 - LOW - fs path check details
T10's symlink-safe resolution is right, but should canonicalize the project root once
at startup and note the resolve-then-open race (mitigate with O_NOFOLLOW/dirfd where
practical; the ACP peer is semi-trusted Vibe). Also T17's log redaction is heuristic
("secret-looking strings"); prefer an explicit denylist of env var names plus never
logging fs payloads/permission request contents that may embed file contents.

### F16 - LOW - No CI anywhere; cross-platform correctness is aspirational
Related to F5: add a CI wave task or fold into T20/T21 deliverables (docs must state
which platforms are CI-verified vs manually verified).

## Answers to the 8 criteria

1. Pure-ACP-client mandate enforcement: PASS with gaps. Objective + decisions state
   the mandate; T10 pins SDK client() API; T09 pins arg-array spawn of vibe-acp; T17
   forbids ~/.vibe access with a decoy-test critic signal; T21 verifies by grep. No
   task description violates the mandate. Gaps: no build-time/CI enforcement (F4),
   no explicit constraint in T07 against LLM deps/own agent loop, authenticate
   handler unassigned (F10). T07/T09/T10/T17/T21 reviewed individually: T09, T10,
   T17, T21 are solid; T07 needs the dependency allowlist (F4).

2. Research phase adequacy: MOSTLY PASS. T01-T04 map to areas A-D with concrete URLs
   (docs.mistral.ai, github.com/mistralai/mistral-vibe, agentclientprotocol.com,
   github.com/agentclientprotocol/typescript-sdk, community repos, opentui/opencode)
   and critic signals require primary-source verification and honest reporting of
   unverifiable claims. Gaps: npm-registry verification of the SDK (F11), TTY/stdio
   behavior of vibe-acp (F7), session resume semantics (F12).

3. Wave/dependency correctness: FAIL. No task depends on a strictly later wave, and
   every wave has <= 2 tasks (cap respected), and same-wave file ownership is disjoint
   (verified per wave: W1, W2, W3, W5, W6, W7, W8, W9, W10, W11 file sets do not
   overlap; W11 is file-disjoint but not dependency-disjoint). Defects: T16 missing
   deps T09/T13/T17 with T17 same-wave (F1); T21 -> T20 same-wave dependency (F2);
   T19 not gated on T18 (F3).

4. Acceptance criteria quality: PASS with minor gaps. Plan-level list has exactly 15
   items and T21 explicitly maps all 15 to evidence. Items are mostly testable
   (fake-agent logs assert zero prompts in --check; orphan-process assertion; decoy
   ~/.vibe fs instrumentation). Mapping: items 1-15 are all covered by at least one
   task's acceptance criteria. Gaps: item 3 "displayed" in UI unassigned (F9); no
   evidence mechanism for item 6/7 beyond component tests (acceptable for v1, note it).

5. Security: MOSTLY PASS. Path traversal + symlink escape tested (T10); stdout purity
   asserted (T09/T10/T17); stderr captured; no secrets in logs via "never log env
   vars" (T09) + redaction (T17); default-ask with never-auto-approve-dangerous incl.
   "config says allow" test (T13); --check no-prompt asserted via fake-agent logs
   (T16); live smoke test excluded as a blocker pending authorization (blockers list).
   Gaps: Windows kill mechanism (F5), client-crash orphans (F6), redaction heuristic
   (F15), auth-required response (F10).

6. Testing: PASS with one wiring gap. Unit (T07-T15, T17), fake-agent integration
   (T10, T12, T13, T18 incl. error + crash + traversal + permission paths), real-vibe
   diagnostic (T19 --check, no prompt). Fake agent as hard gate is a recorded decision
   and T18 precedes any prompt-capable usage, but T19 is not dependency-gated on T18
   (F3) - fix by adding the edge or the explicit carve-out.

7. Missing risks: ACP v2 evolution is acknowledged (tolerate unknown, don't force v2)
   but lacks an SDK upgrade policy (F11); Windows process-group kill unspecified (F5);
   vibe-acp TTY/stdout behavior not researched (F7); session resumption semantics
   partial (F12); terminal release on agent crash covered by T18 crash + no-orphan
   assertion, client crash not (F6); config dir collision handled (separate
   XDG/%APPDATA% dir, T17); plus client-crash signal handlers (F6), no CI (F5/F16),
   projectDir validation (F14).

8. Overengineering: PASS. Scope stays Vibe-only first release: single configurable
   executable path, no agent registry/multi-agent abstraction, fake agent only in
   tests/, load/list/close only when advertised, docs limited to 7 deliverables. 21
   tasks is heavy but driven by the mandated phase structure and concurrency cap 2.

## Decision blockers
- F1 and F2 must be fixed before execution (wave graph would mis-order or deadlock).
- F3 should be fixed or explicitly carve-out documented in decisions.

## Positive confirmations (evidence-based)
- All 15 plan acceptance criteria are individually mapped to task acceptance criteria.
- Every wave has at most 2 tasks; no later-wave dependencies; same-wave file ownership
  is disjoint.
- T17's critic signal (decoy ~/.vibe/.env under temp HOME, prove not read) is exactly
  the right credential-isolation test.
- T16's "assert zero prompts via fake-agent logs" makes --check non-billability
  testable, not aspirational.
- Live real-Vibe smoke test is correctly excluded and tracked as a blocker, not a task.
