# W1 core-extraction research: reusable Ink-free ACP core facade (src/vibe/)

Task: w1-core-extraction, plan 20261124-opencode-vibe-plugin. Read-only wrt src/;
this file is the only artifact. Repo HEAD aecb2c5, working tree clean except this
plan dir. All findings below were verified by reading/grepping the tree at HEAD.

## 1. Evidence: the extraction is a facade, not a fork

Grep over `src/**/*.ts(x)` for any static or dynamic import of `tui/` or `cli/`
outside `src/tui`, `src/cli` and `src/app.ts`:

    grep -rn -E 'from "(\.\./)+((tui|cli)/)|from "\./(tui|cli)/|import\("\./(tui|cli)/' src \
      | grep -v '^src/tui\|^src/cli\|^src/app.ts'   ->   no matches (exit=1)

Concrete matches that DO exist (the only ones):

- `src/app.ts:35-36` imports `./tui/shell/plain.js` and `./tui/types.js`
  (render-mode helpers only).
- `src/app.ts:307` dynamically imports `./cli/app-root.js` (lazy Ink root).
- `src/cli/app-root.tsx:14-15` imports `../tui/conversation/Conversation.js` and
  `../tui/shell/App.js`.
- `src/cli/main.ts:14` imports `../app.js`; `src/cli/main.ts:15` imports
  `../process/index.js` (installExitGuards).

Therefore `src/core`, `src/logging`, `src/config`, `src/process`, `src/acp`,
`src/session`, `src/state`, `src/permissions` never import `src/tui` or `src/cli`.
The index barrels even state this invariant in their headers (e.g.
`src/acp/index.ts:4-5`, `src/session/index.ts:5`, `src/permissions/index.ts:4-5`,
`src/process/index.ts:5`, `src/state/index.ts:4`, `src/core/index.ts:4`).

IMPORTANT (critic revision): `eslint.config.mjs` carries ONLY mandate rules.
`bannedImportPaths` (lines 14-51) = child_process exec*, node:net/http/https;
`bannedImportPatterns` (53-75) = @mistralai/*, keyring modules; `restrictedSyntax`
(77-100) = MISTRAL_API_KEY reads, dynamic @mistralai, execSync/execFileSync,
`listen()`. There is NO import-direction rule for tui/cli anywhere in the config
(verified by reading the whole file, lines 1-140). So ESLint cannot prove the
facade boundary; the import-graph unit test (section 6) is the only enforcement
and must cover BOTH `src/tui` AND `src/cli`. (Do not cite eslint for direction.)

`scripts/audit-mandate.mjs` scans only `src/ tests/ scripts/ bin/` against a root
dependency allowlist; root `package.json` has no `exports` today. A new
`src/vibe/` facade needs no new dependencies, so audit:mandate stays green; the
plugin package must live outside those dirs (per plan decision).

## 2. Reused modules: as-is vs wrapped vs new

Reused AS-IS (zero code change):

- `src/core/**` (types, errors, config schema, capabilities, transport/process/
  permissions/state contracts). Pure; imports nothing higher.
- `src/logging/**` (logger, redact; NULL_LOGGER for headless consumers).
- `src/config/**` (only for `AppConfig` fields the facade reads: startupTimeoutMs,
  requestTimeoutMs, permissionPolicy; discovery default lives in process/).
- `src/process/discovery.ts|env.ts|handle.ts|kill.ts|platform.ts|stderr.ts`.
- `src/acp/**` (client.ts AcpClient: start() -> CapabilityLedger with
  protocolVersion 1, capability ledger, onUpdate/onDisconnect/
  registerRequestHandler, fail-closed '*' fallback; fs.ts + path-guard.ts RootSet;
  terminal.ts; registry.ts).
- `src/session/**` (SessionManager: one active session per client at
  manager.ts:147-151, newSession(projectDir) realpaths cwd, prompt()
  one-at-a-time PromptInFlightError, cancel() 5s settle, close(), shutdown();
  types: SessionHandle/PromptResult).
- `src/state/**` (createStateStore; beginTurn turn-closed gate store.ts:87,193).
- `src/permissions/**` (PermissionManager: registerAsHandler after client.start,
  answer(requestId, optionId|"cancelled"), cancelAllPending(reason),
  subscribe; policy.ts classifyOption/isDangerousRequest/pickAutoAllowOption;
  toRequestPermissionResponse: selected->optionId, cancelled/timeout->cancelled).

CHANGED (one additive option only):

- `src/process/manager.ts`: add a plugin-safe guard subset (section 5). No
  behavior change for the existing `installExitGuards` signature.

NEW:

- `src/vibe/index.ts` (+ optionally `src/vibe/facade.ts`, `src/vibe/guards.ts`):
  the public facade below.
- `tests/unit/vibe-imports.test.ts`: the import-graph enforcement test.
- `package.json`: `exports` map entry `./vibe` -> `./dist/vibe/index.js` (no new
  dependencies; audit-mandate unaffected).

REWIRED (consumer A):

- `src/app.ts`: `composeApp` delegates the headless start sequence
  (discover -> spawn -> AcpClient -> initialize/capability validation ->
  PermissionManager.registerAsHandler -> SessionManager -> newSession) to
  `createVibeAgent`, then keeps its own renderer/submit/quit/stop logic on top of
  the returned handles. `src/cli/main.ts` keeps owning the global
  `installExitGuards` registration exactly as today (lines 103-114).

## 3. Proposed public interface (src/vibe/index.ts)

All types re-exported from the existing modules; nothing is re-declared.

```ts
// src/vibe/index.ts
import type { Logger } from "../core/logging.js";
import type { AppConfig } from "../core/config.js";
import type { Unsubscribe } from "../core/types.js";
import type { SessionId, StopReason, Usage } from "../core/types.js";
import type {
  PendingPermission,
  PermissionOutcome,
} from "../core/permissions.js";
import type {
  SessionUpdateEvent,
  DisconnectEvent,
  CapabilityLedger,
} from "../acp/index.js";
import type { SessionHandle, PromptResult } from "../session/index.js";
import type { ProcessManager, ManagedProcessHandle } from "../process/index.js";
import type { AcpClient } from "../acp/index.js";
import type { SessionManager } from "../session/index.js";
import type { PermissionManager } from "../permissions/index.js";
import type { StateStore } from "../state/index.js";

/** A single permission request as seen by the injected callback. */
export type VibePermissionRequest = PendingPermission;

/**
 * Decision returned by the injected callback. "allow_once" maps to the
 * request's single-use allow option, located dynamically via
 * permissions/policy.ts classifyOption(optionId) === "allow" AND
 * kind !== "allow_always" (never a hardcoded id; allow_session /
 * allow_permanent / reject classes are never selected by the facade).
 * "deny" maps to PermissionManager.answer(id, "cancelled") = deny on the wire.
 * If no single-use allow option exists, the facade fails closed (deny).
 */
export type VibePermissionDecision =
  | { readonly kind: "allow_once" }
  | { readonly kind: "deny" };

/** Typed streaming event: the AcpClient onUpdate payload, per session. */
export type VibeStreamEvent = SessionUpdateEvent;

export interface VibeCoreOptions {
  /** Project directory; realpath-resolved by SessionManager.newSession. */
  readonly projectDir: string;
  /** Explicit executable; omitted = existing discovery chain (config -> PATH -> known). */
  readonly executablePath?: string;
  /** Literal agent argv (arg array, spawn shell:false). */
  readonly args?: readonly string[];
  /** Explicit env overrides merged over the process/env.ts allowlist. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly logger?: Logger;
  readonly config?: Pick<AppConfig, "startupTimeoutMs" | "requestTimeoutMs" | "permissionPolicy">;
  readonly permissionTimeoutMs?: number;
  readonly cancelTimeoutMs?: number;
  /**
   * Injected permission callback. Consumer B supplies it (OpenCode
   * permission.assert bridge). Consumer A may omit it and instead drive
   * `agent.permissions` interactively (subscribe/answer) as the TUI does today.
   */
  readonly permissionHandler?: (
    request: VibePermissionRequest,
  ) => Promise<VibePermissionDecision>;
  readonly onEvent?: (event: VibeStreamEvent) => void;
  readonly onDisconnect?: (event: DisconnectEvent) => void;
}

export interface VibeAgent {
  readonly projectDir: string;
  readonly executablePath: string;
  readonly pid: number;
  readonly ledger: CapabilityLedger;
  /** Underlying handles, exposed so consumer A can keep its renderer wiring. */
  readonly client: AcpClient;
  readonly session: SessionManager;
  readonly permissions: PermissionManager;
  readonly store: StateStore;
  readonly processManager: ProcessManager;

  /** ACP session/new for options.projectDir; one session per client. */
  createSession(): Promise<SessionHandle>;
  /**
   * One task = one prompt. Resolves with the agent's stop reason when the
   * turn settles; opts.signal abort -> cancel() + pending permissions denied.
   */
  runTask(prompt: string, opts?: { readonly signal?: AbortSignal }): Promise<PromptResult>;
  /** session/cancel + cancelAllPending("session-cancel"); settles in cancelTimeoutMs. */
  cancel(): void;
  /** Gated session/close (when advertised) + client close. */
  close(): Promise<void>;
  /**
   * Idempotent full teardown, safe on connection loss: permissions
   * cancelAllPending("shutdown"|"connection-lost") -> session.shutdown() ->
   * client.close -> ProcessManager.shutdown ladder -> killAllSync fallback.
   */
  dispose(): Promise<void>;
}

/**
 * discover executable + spawn vibe-acp (arg array, shell:false, env allowlist)
 * + ACP v1 initialize + capability validation + wire the permission handler.
 * Session creation is explicit via createSession().
 */
export async function createVibeAgent(options: VibeCoreOptions): Promise<VibeAgent>;

/** Plugin-safe global guard: process.on("exit") reap-only. See section 5. */
export function installReapOnlyGuard(manager: ProcessManager): Unsubscribe;
```

Implementation notes (wrap, do not rewrite):

- createVibeAgent mirrors app.ts runStart (app.ts:414-481): resolveExecutablePath,
  spawnAgent({label: CLIENT_NAME}), new AcpClient({process, clientInfo,
  projectRoot, logger, requestTimeoutMs}), await client.start() (initialize +
  capability ledger), permissions.registerAsHandler(client) (last registration
  wins over the fail-closed default), new SessionManager, onCancel ->
  cancelAllPending("session-cancel"), onDisconnect -> store.setConnection +
  onDisconnect callback.
- Permission wiring: subscribe to PermissionManager events; on "request",
  call options.permissionHandler(req); map allow_once via
  permissions.policy (classifyOption === "allow" && kind !== "allow_always",
  i.e. reuse pickAutoAllowOption semantics restricted to the offered options)
  and answer(requestId, optionId); deny -> answer(requestId, "cancelled").
  With no handler supplied, the manager keeps its current fail-closed/ask
  behavior and consumer A answers through agent.permissions.answer.
- runTask wires opts.signal: on abort -> this.cancel() (session.cancel +
  cancel hooks -> cancelAllPending("session-cancel")); the d18b70b turn-closed
  gate (state/store.ts:87,193; session/manager.ts:235) is preserved because the
  facade uses SessionManager/StateStore unchanged.
- dispose() mirrors app.ts runStop (app.ts:353-407) minus renderer/store
  connection cosmetics, memoized like stopPromise.

## 4. app.ts rewiring plan (consumer A, zero behavior change)

1. runStart: replace the inline resolve/spawn/AcpClient/permissions/session
   block with `const agent = await createVibeAgent({...})` using
   `permissionHandler` omitted (TUI answers via `runtime.permissions`) and
   `onDisconnect` forwarding to the existing done.resolve() logic.
2. runtime exposes agent.session / agent.client / agent.store /
   agent.permissions / agent.processManager exactly as today (AppRuntime shape
   unchanged), so cli/main.ts, tui and all integration tests
   (tests/integration/e2e.test.ts, cli.test.ts, helpers/client-runner.mjs) keep
   compiling and passing unmodified.
3. submit/cancel stay in app.ts (prompting flag + activity listeners are UI
   concerns): submit -> agent.session.prompt, cancel -> agent.cancel.
4. runStop: keep the exact order (permissions.cancelAllPending("shutdown") ->
   session.shutdown() -> cleanup listeners -> manager.shutdown(handle) with the
   same ShutdownOptions -> waitForExit -> killAllSync -> store.setConnection ->
   logger.flush), now via agent.dispose() for the agent graph plus the
   renderer teardown that stays in app.ts.
5. cli/main.ts: unchanged; it remains the sole owner of the full
   installExitGuards registration for consumer A (lines 103-114).

## 5. Global process-handler ownership (critic revision 1)

What installExitGuards registers today (src/process/manager.ts:239-257):

- `process.on("exit", onExit)` where onExit = manager.killAllSync() (sync SIGKILL
  reap of every live tree).
- `manager.installSignalHandlers(...)` registering `process.on("SIGINT"|"SIGTERM"|"SIGHUP")`
  (manager.ts:210-224); each handler runs shutdownAll AND, if
  `process.exitCode === undefined`, SETS `process.exitCode = 128 + signum`
  (manager.ts:247, signalExitCode 130/143/129).

So the full guard mutates the host process exit code and stacks signal handlers.
In the OpenCode plugin host that is forbidden: the plugin must never change
OpenCode's exit code nor install signal handlers (OpenCode owns its own
lifecycle).

Ownership split:

- Consumer A (standalone CLI/TUI): unchanged. `src/cli/main.ts:103-114`
  registers the full `installExitGuards(runtime.processManager, {reason:
  "tui-signal", onSignal: () => runtime.quit()})` after start and detaches in
  the finally after `runtime.done`. app.ts itself never touches global handlers.
- Consumer B (OpenCode plugin): plugin-safe subset ONLY. Single registration at
  plugin load in setup(), removed in the returned cleanup; per-invocation
  cleanup only in `finally` inside execute (close/dispose), never new global
  handlers.

Required code change (additive, in src/process/manager.ts): add an options flag
or a sibling function, e.g.

```ts
export interface ExitGuardOptions {
  readonly reason?: string;
  readonly onSignal?: (signal: NodeJS.Signals) => void;
  /**
   * Plugin-safe subset: register ONLY the "exit" reap (killAllSync). No
   * SIGINT/SIGTERM/SIGHUP handlers, no process.exitCode mutation. For hosts
   * (e.g. the OpenCode plugin) that must not touch host signal handling.
   */
  readonly reapOnly?: boolean;
}
// or equivalently: export function installReapOnlyGuard(manager): Unsubscribe {
//   const onExit = () => { manager.killAllSync(); };
//   process.on("exit", onExit);
//   return () => { process.off("exit", onExit); };
// }
```

installExitGuards(manager, {reapOnly: true}) then registers exactly one
`process.on("exit")` listener doing killAllSync and nothing else. The facade
re-exports it as `installReapOnlyGuard`. Tests: extend
tests/unit/process.test.ts "client-crash guards" block (line 704-730) with a
case asserting reapOnly adds an "exit" listener, adds ZERO SIGINT/SIGTERM/SIGHUP
listeners, never assigns process.exitCode (spy on the exitCode setter or assert
value unchanged after invoking the captured signal path), and removes cleanly.

Plugin-side contract (consumer B):

- setup(ctx): `const detach = installReapOnlyGuard(sharedProcessManager)` once;
  return cleanup that calls detach() (plus tool registration dispose).
- execute(): `try { ... } finally { await agent.dispose(); }` only. dispose()
  performs session close + client close + shutdown ladder + killAllSync fallback
  (bounded), so a crashed/lost agent connection is still reaped per invocation
  without any global handler; the load-time exit reap covers host-exit orphans.
- grep assertion for W4/W8: no `process.on(` outside the single guard call site
  in the plugin package; no `process.exitCode` assignment in plugin code.

## 6. Enforcement test spec (critic revision 2)

Location: `tests/unit/vibe-imports.test.ts` (new; root unit suite, vitest, 30s
timeout per vitest.config.ts). There is NO existing import-graph test today
(grep over tests/ for graph/direction checks: no matches) and eslint has no
import-direction rule (section 1), so this test is the sole enforcement and
must cover BOTH src/tui AND src/cli.

Algorithm:

1. Resolve repo root from import.meta.url (tests/unit -> ../..).
2. Entry: src/vibe/index.ts. BFS/DFS over static imports: read each .ts/.tsx
   file, regex all `from "..."` and `import "..."` specifiers plus dynamic
   `import("...")`; resolve relative specifiers (".js" -> ".ts"/".tsx", directory
   -> index.ts); skip bare/node: specifiers.
3. Collect the reachable set of src/ files.
4. Assert: no reachable file path is inside src/tui/ or src/cli/; AND no import
   specifier in any reachable file matches /(^|\/)(tui|cli)\// (covers deep and
   barrel imports). Fail with the offending chain (entry -> ... -> offender).
5. Also assert src/vibe/index.ts itself exists and is the package export target
   (package.json exports["./vibe"]).

Negative-evidence note recorded during research: the same walk over
src/acp|src/session|src/state|src/permissions|src/process|src/core|src/logging|
src/config yields zero tui/cli imports at HEAD aecb2c5 (grep evidence, section 1),
so the test passes today for the underlying modules and will guard src/vibe/.

## 7. Gaps / assumptions

- The exact OpenCode V2 plugin API (consumer B side) is pinned by w1-opencode-api,
  not here; this file only fixes the core side of the boundary.
- VibeAgent exposes the underlying manager handles for consumer A; if W2 prefers a
  narrower surface, app.ts can keep constructing managers directly and the facade
  can be adopted incrementally - but the plan decision is both consumers use it.
- F2 (vibe 3.1.2 runs builtin tools under OS permissions; ACP fs/terminal handlers
  not invoked) is out of scope here but constrains what the facade may claim:
  the permission callback is the only control point, so the facade must keep
  PermissionManager in the loop for every request (no bypass).
