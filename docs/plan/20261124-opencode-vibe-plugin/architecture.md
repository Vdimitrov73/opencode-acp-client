# Architecture - plan 20261124-opencode-vibe-plugin

Revision 2 (CONFIRMED at the W2 architecture consolidation gate, 2026-11-24).
Every value below is locked. Evidence: `research/opencode-plugin-api.md`
(live-proven against the installed opencode v2.4.1 binary and the
`@opencode/plugin@2.4.1` / `@opencode/schema@2.4.1` npm tarballs),
`research/core-extraction.md`, `research/security-permissions.md`,
`research/testing.md`. Where the two W1 files disagreed, the live-proven /
typings-quoted evidence wins (e.g. `Tool.Context` has NO directory field;
cwd comes from `ctx.session.get`; `action` in `permission.assert` is a free
string, so fail-closed is plugin-side). There are no remaining TBDs.

Supported-version statement: this design targets **opencode v2.4.1, V2
plugin API only** (`@opencode/plugin@2.4.1`). V1 (`@opencode-ai/plugin`) is
proven absent from the installed binary (0 string matches). Other opencode
versions are out of scope.

## 1. Installed OpenCode verdict (evidence summary)

- Installed orchestrator: `opencode v2.4.1` at `/home/vlad/.opencode/bin/opencode`
  (single binary; `opencode2` is a sh wrapper exec'ing it). Debian WSL, user
  `vlad`. Global config: `/home/vlad/.config/opencode/opencode.json`
  (model/agent/provider/mcp keys; no `plugins` key today; md5
  1c527676f225ce457c3b101a764d4b49, untouched by all research).
- V2-only verdict proven from the binary: `@opencode/plugin` (64 matches) +
  subpaths, `.opencode/plugins/` autoload, `permission.assert`, `codemode`,
  `Tool.Error`, `allow_once`/`allow_always` option kinds; V1 markers
  (`@opencode-ai/plugin`, `tool.execute.after`, `experimental_workspace`) all
  0 matches. The `@opencode-ai/plugin@1.19.0` copy in
  `~/.config/opencode/node_modules` is a leftover V1 SDK, not evidence of V1
  support. Matching SDK: `@opencode/plugin@2.4.1` (npm latest, published
  2026-11-23T15:45Z, same release train as the binary).
- Loading: config key `plugins` (plural), entries `(string | { package,
  options? })[]` (`@opencode/schema@2.4.1` `dist/config/plugin.d.ts`). Object
  form `{ "package": "/abs/dir", "options": {...} }`; configured local paths
  must be directories; relative paths resolve from the config file's dir.
  Local dirs also autoload from `.opencode/plugins/` (project) and
  `<config-dir>/plugins/` (global). Minimal local dir: `package.json` with
  `name` + `exports`, or root `index.{ts,js}` / `server.{ts,js}`.
- `@opencode/plugin` import resolution for a local plugin dir (proven live):
  plugin-local `node_modules/@opencode/plugin` WINS when present (pin 2.4.1
  there); otherwise the host injects its bundled SDK (static import works,
  `import.meta.resolve` fails). So the plugin package declares and installs
  its own `@opencode/plugin@2.4.1` dependency.
- `ctx.options` receives the entry `options` verbatim (`{}` when autoloaded);
  proven live with `{ "from": "config-entry" }`.

## 2. Locked tool registration (consumer B entry point)

Package layout (repo-root `opencode-plugin/`, deliberately outside
`scripts/audit-mandate.mjs` SCAN_DIRS = `src tests scripts bin`):

```
opencode-plugin/
  package.json        name "opencode-vibe-delegate", type module,
                      exports { ".": "./dist/index.js" },
                      dependencies { "@opencode/plugin": "2.4.1" (exact pin),
                                     "opencode-acp-client": "file:.." },
                      devDependencies typescript + vitest, own scripts (build),
                      committed package-lock.json
  tsconfig.json       strict ESM NodeNext, outDir dist
  src/index.ts        default export Plugin.define({ id, setup })  (below)
  src/semaphore.ts    createSemaphore(limit: number): { acquire(), release() }
  src/cwd.ts          resolveSessionCwd(ctx, context, inputCwd?)
  src/permission-bridge.ts  bridgePermission(req, context, ctx, timeouts)
  src/progress.ts     emitProgress(event, context)  (throttled, {status} only)
  src/execute.ts      the tool execute body (section 4)
  src/result.ts       formatResult / formatFailure (section 10)
  tests/              own vitest (include tests/**/*.test.ts, 30 s, temp dirs)
  dist/               build output
```

Locked registration code shape (`opencode-plugin/src/index.ts`):

```ts
import { Plugin } from "@opencode/plugin";
import { createVibeAgent, installReapOnlyGuard } from "opencode-acp-client/vibe";

export default Plugin.define({
  id: "opencode-vibe-delegate",
  async setup(ctx) {
    // Plugin-safe global guard: exit-only reap, NO signal handlers, NO
    // process.exitCode mutation. Registered ONCE here, removed in cleanup.
    const detachGuard = installReapOnlyGuard(sharedProcessManager);
    const slot = createSemaphore(Number(ctx.options?.concurrency ?? 1));
    const registration = await ctx.tool.transform((editor) => {
      editor.add({
        name: "delegate_to_mistral_vibe",   // namespace-less => exact id, PROVEN live
        description: "Delegate a task to Mistral Vibe (vibe-acp) in this project directory. One isolated vibe-acp subprocess and one ACP session per call; permissions are surfaced to you via permission.assert and answered at most allow_once.",
        input: {
          type: "object",
          properties: {
            task: { type: "string", description: "The task for Mistral Vibe." },
            cwd: { type: "string", description: "Optional subdirectory of the session workspace to run in. Must resolve inside the session worktree after realpath; default = session worktree root." },
            timeoutMs: { type: "integer", minimum: 1_000, maximum: 3_600_000, description: "Optional execution timeout override (default 600000). The permission wait never counts against it." }
          },
          required: ["task"],
          additionalProperties: false
        },
        options: { codemode: false },       // direct listing to the model, not Code Mode
        execute: async (input, context) => { /* section 4 */ }
      });
    });
    return async () => {
      await registration.dispose();        // idempotent
      detachGuard();
    };
  }
});
```

Effective tool id: `editor.add({ name: "delegate_to_mistral_vibe" })` with no
namespace yields exactly `delegate_to_mistral_vibe` - PROVEN live: probe
plugin's `ctx.tool.list()` returned ids including exactly
`delegate_to_mistral_vibe` (research/opencode-plugin-api.md (c)).
`codemode: false` (or unset) lists the tool directly to the model;
`codemode: true` would hide it in the Code Mode catalog - not wanted.

## 3. Locked core facade (consumer A + B shared), src/vibe/index.ts

```ts
export interface VibeCoreOptions {
  readonly projectDir: string;                 // realpath-resolved by SessionManager.newSession
  readonly executablePath?: string;            // omitted = discovery chain (config -> PATH -> known)
  readonly args?: readonly string[];           // literal argv, spawn shell:false
  readonly env?: Readonly<Record<string, string | undefined>>;  // explicit overrides over the allowlist
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly logger?: Logger;
  readonly config?: Pick<AppConfig, "startupTimeoutMs" | "requestTimeoutMs" | "permissionPolicy">;
  readonly permissionTimeoutMs?: number;       // default 300_000
  readonly cancelTimeoutMs?: number;           // default 5_000
  readonly permissionHandler?: (request: PendingPermission)
    => Promise<{ kind: "allow_once" } | { kind: "deny" }>;
  readonly onEvent?: (event: SessionUpdateEvent) => void;
  readonly onDisconnect?: (event: DisconnectEvent) => void;
}

export interface VibeAgent {
  readonly projectDir: string;
  readonly executablePath: string;
  readonly pid: number;
  readonly ledger: CapabilityLedger;
  readonly client: AcpClient;        // exposed so consumer A keeps its wiring
  readonly session: SessionManager;
  readonly permissions: PermissionManager;
  readonly store: StateStore;
  readonly processManager: ProcessManager;
  createSession(): Promise<SessionHandle>;                    // ACP session/new for projectDir
  runTask(prompt: string, opts?: { readonly signal?: AbortSignal }): Promise<PromptResult>;
  cancel(): void;                     // session/cancel + cancelAllPending("session-cancel"), settles in cancelTimeoutMs
  close(): Promise<void>;             // gated session/close + client close
  dispose(): Promise<void>;           // idempotent full teardown incl. connection loss
}

export async function createVibeAgent(options: VibeCoreOptions): Promise<VibeAgent>;
export function installReapOnlyGuard(manager: ProcessManager): Unsubscribe;
```

Semantics (locked):

- `createVibeAgent` = discover executable (never hardcoded) + spawn (arg
  array, `shell: false`, `buildChildEnv` allowlist + explicit overrides) +
  ACP v1 initialize + capability validation + wire `permissionHandler` via
  `PermissionManager.registerAsHandler` (last registration wins over the
  fail-closed `*` fallback). Session creation is explicit via
  `createSession()`.
- Reverse mapping (facade-side, locked): `{kind:"allow_once"}` -> pick
  dynamically from the request's own options the first option with
  `classifyOption(optionId) === "allow" && option.kind !== "allow_always"`
  (policy.ts:78-85 `pickAutoAllowOption` semantics; never a hardcoded id;
  `allow_session*` / `allow_permanent*` / `allow_always*` NEVER selected) ->
  `answer(requestId, optionId)` -> wire `{outcome:{outcome:"selected",optionId}}`.
  `{kind:"deny"}`, missing one-time option, timeout, abort, or
  `cancelAllPending` -> `answer(requestId, "cancelled")` -> wire
  `{outcome:{outcome:"cancelled"}}` (deny on the Vibe side).
- `runTask` wires `opts.signal`: on abort -> `cancel()`; the d18b70b
  turn-closed gate (state/store.ts:87,193; session/manager.ts:235) is
  preserved because the facade uses SessionManager/StateStore unchanged.
- `dispose()` is idempotent (memoized like app.ts stopPromise):
  `cancelAllPending("shutdown"|"connection-lost")` -> `session.shutdown()` ->
  `client.close()` -> ProcessManager shutdown ladder -> `killAllSync()`
  fallback, all bounded.
- Module reuse: `core/ logging/ config/ process/ acp/ session/ state/
  permissions/` as-is. Only additive change: `reapOnly` guard option in
  `src/process/manager.ts` (exported through the facade as
  `installReapOnlyGuard`): registers ONLY `process.on("exit", () =>
  manager.killAllSync())`; NO SIGINT/SIGTERM/SIGHUP handlers, NO
  `process.exitCode` mutation. Consumer A (`src/cli/main.ts`) keeps the full
  `installExitGuards` unchanged.
- Enforcement: `tests/unit/vibe-imports.test.ts` BFS-walks the import graph
  from `src/vibe/index.ts` (static + dynamic imports, relative specifiers,
  `.js` -> `.ts`) and asserts NO reachable module is under `src/tui/` or
  `src/cli/`. ESLint has NO import-direction rules (verified:
  eslint.config.mjs carries only mandate rules), so this test is the ONLY
  enforcement and covers BOTH tui and cli.
- `package.json` gains `exports: { "./vibe": "./dist/vibe/index.js" }` (and
  `"."` only if anything resolves the package by name); NO new root
  dependencies, so `audit:mandate` (which does not inspect exports) stays
  green. The plugin imports the core as `opencode-acp-client/vibe` via its
  `file:..` dependency.

## 4. Locked tool execute body (semaphore-corrected shape)

The critic-blocking semaphore leak is fixed: the slot is acquired
IMMEDIATELY BEFORE the try, and `createVibeAgent` runs INSIDE the try, so a
discovery/spawn/init failure cannot hold the slot (covered by isolation test
T3 "failed createVibeAgent releases the slot"):

```ts
// opencode-plugin/src/execute.ts
execute: async (input, context) => {
  const cwd = await resolveSessionCwd(ctx, context, input.cwd);  // throws Tool.Error, fail closed
  await slot.acquire();
  let agent: VibeAgent | undefined;
  try {
    agent = await createVibeAgent({
      projectDir: cwd,
      permissionTimeoutMs: ...,          // default 300_000
      permissionHandler: (req) => bridgePermission(req, context, ctx),
      onEvent: (ev) => emitProgress(ev, context),
      onDisconnect: () => {},
      ...(input.timeoutMs ? { /* execution timeout wiring */ } : {})
    });
    await agent.createSession();
    const result = await agent.runTask(input.task, { signal: context.signal });
    return { content: formatResult(result), metadata: { status: result.status } };
  } catch (err) {
    return { content: formatFailure(err), metadata: { status: "failed" } };
  } finally {
    await agent?.dispose();   // bounded, idempotent; reaps subprocess
    slot.release();
  }
}
```

Per-invocation cleanup happens ONLY in this `finally`. The only global
handler is the single reap-only guard registered in `setup` and removed in
its cleanup. Grep assertions (W4/W8): plugin code contains no
`process.on(` outside the single guard call site, no `process.exitCode`
assignment, no signal handlers.

## 5. Locked cwd resolution algorithm (opencode-plugin/src/cwd.ts)

`Tool.Context` in 2.4.1 has NO directory/worktree field (typings-quoted:
`sessionID, agent, messageID, id, codemode?, signal, progress`). Locked
algorithm:

1. `const info = await ctx.session.get({ sessionID: context.sessionID })`;
   read `info.location.directory` (string). Missing/unreadable -> Tool.Error
   (fail closed); NEVER fall back to `ctx.location.directory` (that is the
   plugin INSTANCE location, proven live to differ from the session's).
2. If `input.cwd` is provided: resolve it against the session directory and
   require containment (step 4) - an optional subdirectory, never an escape.
3. Validate: non-empty, no NUL, `path.isAbsolute`, `fs.stat` ->
   `isDirectory()` true.
4. `const real = await fs.realpath(candidate)`; build
   `buildRootSet({ cwd: real })` (src/acp/path-guard.ts:49-70) and route every
   later path use through `assertReadable` / `assertWritable` /
   `assertDirectoryInside` (path-guard.ts:108-165); symlink escape rejected
   (path-guard.ts:158-160).
5. Pass `real` as `projectDir` (SessionManager realpaths again); report
   `cwd` in the result. Never pass a relative path or the plugin package dir.

## 6. Locked permission bridge

ACP -> OpenCode, on every Vibe `session/request_permission`
(`PendingPermission` = `{ id, sessionId, toolCall: { toolCallId, title,
name, kind }, options[], dangerous, receivedAt }`). Every assert carries:

- `sessionID: context.sessionID`, `agent: context.agent`
- `source: { type: "tool", messageID: context.messageID, id: context.id }`
  (the ONLY Source variant the schema allows)
- `save: []` ALWAYS - nothing can ever be persisted (proven live)
- `metadata: { requestId: req.id, acpSessionId: req.sessionId,
  toolCallId: req.toolCall.toolCallId, tool: req.toolCall.name,
  title: req.toolCall.title, kind: req.toolCall.kind, dangerous: req.dangerous }`

Mapping table (validated against `@opencode/plugin@2.4.1` +
`@opencode/schema@2.4.1`; `action` is a FREE string - custom actions are
allowed at runtime and the default base policy allows `*`, so fail-closed
must be plugin-side):

| ACP toolCall.kind | assert action | resources |
|---|---|---|
| `read` | `"read"` | `[path-or-pattern]` parsed from title/name, fallback `[title]` |
| `edit`, `write` | `"edit"` | `[file path]` from title, fallback `[title]` |
| `delete`, `move` | `"edit"` | `[file path]` (original kind kept in metadata) |
| `execute` | `"shell"` | `[command string]` from title |
| anything else / unparseable | FAIL CLOSED: deny WITHOUT calling assert | - |

- assert resolves (`Promise<void>`) -> allowed -> facade decision
  `{kind:"allow_once"}` -> allow_once option id (dynamic, section 3).
- assert rejects (`Tool.Error` on deny rule / rejection with feedback /
  plain rejection) -> `{kind:"deny"}` -> wire `cancelled`.
- assert never settles -> raced against `permissionTimeoutMs` (default
  300_000, `unref()`ed) and `context.signal` -> deny.
- The permission wait NEVER counts against `executionTimeoutMs` (default
  600_000): the execution timer is CLEARED while a permission request is
  pending and RE-ARMED on decision.
- Dangerous kinds (execute/edit/write/delete/move, policy.ts DANGEROUS_TOOL_KINDS)
  and dangerous option classes are never auto-approved; there is no
  auto-approval path at all.

Reverse mapping (OpenCode -> ACP) is locked in section 3: allow maps ONLY to
the dynamically-picked one-time allow option (`classifyOption === "allow" &&
kind !== "allow_always"`); reject / deny / timeout / abort / missing one-time
option -> wire `cancelled`; never `allow_always` / `always` /
`allow_session_*` / `allow_permanent_*`. OpenCode reply decisions on the wire
are only `once` / `always` / `reject` (runtime 400 otherwise), but even an
OpenCode "always" reply cannot persist because `save: []`, and the ACP answer
stays allow_once.

## 7. Locked progress mapping (opencode-plugin/src/progress.ts)

`ToolContext.progress: (update: Tool.Metadata) => Promise<void>` where
`Tool.Metadata = Readonly<Record<string, any>>`; only `status` is documented
in 2.4.1 - the plugin sends `{ status }` ONLY (no percentage or richer keys).
Mapping: text deltas -> throttled status line; tool_call start/update -> tool
title + kind; plan -> entries; usage/context -> throttled `ctx x/y%`; errors
-> status. Throttle: min interval (100-250 ms) + always emit first/last and
state transitions; cap status length. Burst test asserts bounded call count.

## 8. Locked cancellation / timeout matrix

| Scenario | Behavior |
|---|---|
| normal completion | runTask resolves; status completed; finally dispose |
| `context.signal` aborts | core cancel(): session/cancel + cancelAllPending("session-cancel") + 5 s settle (cancelTimeoutMs); turn-closed gate (d18b70b) drops late notifications; status cancelled with partial info; finally dispose |
| pending permission when aborted | assert raced to deny; ACP answer cancelled immediately; no hang past the 5 s settle |
| late notifications after cancel | dropped by the d18b70b turn-closed gate; regression test `late-updates` |
| connection loss / subprocess exit mid-turn (EOF exit 0 = `conn-loss`, exit 1 = `crash`) | runTask rejects connection-closed; cancelAllPending("connection-lost"); status failed with retained partial events; dispose reaps; no orphan |
| execution timeout (input.timeoutMs or default 600_000) | timer fires (cleared while permission pending) -> cancel path -> status cancelled/failed + partial; dispose |
| permission timeout (default 300_000, unref'd) | deny -> wire cancelled; execution clock untouched |
| plugin shutdown mid-invocation | setup cleanup disposes registration + removes reap-only guard; the in-flight execute's finally still disposes; slot released |
| two simultaneous calls | slot=1 serializes; separate object graphs (own subprocess/client/session) so no cross-talk |

Timeout split (locked defaults from source): startup 30_000
(core/config.ts:23), ACP request 120_000 (core/config.ts:24), permission
wait 300_000 unref'd (permissions/manager.ts:41), cancel settle 5_000
(session/manager.ts:49), execution cap 600_000 plugin-side (cleared during
permission pending). Shutdown ladder bounds unchanged (stdin EOF 1 s,
SIGTERM 1 s, SIGKILL, 500 ms sweep, bounded drain).

## 9. Locked result schema (opencode-plugin/src/result.ts)

Execute returns `Tool.Result = { output?, content?, metadata? }`:
`{ content: <plain-text structured report>, metadata: { status } }`.
Report fields: status (`completed` | `cancelled` | `failed`), cwd, summary,
filesChanged split `reported` (Vibe's claims) vs `verified` (observed via ACP
tool_call_update diff content / fs results - never exit code 0 alone), real
ACP diffs, tests mentioned (marked unverified), issues, final assistant
text, usage. Untrusted-output rules: cap total size, strip ANSI, truncate at
a character boundary, never execute or parse Vibe-authored strings as
instructions, render as data only. Failure/cancel returns partial info +
status, never a hang and never an orphan.

## 10. Security model (locked)

- F2 restated: Vibe 3.1.2 local mode runs its own builtin tools
  (`file_system.*`, `bash`) inside the Vibe process under OS permissions;
  the ACP `fs/*` / `terminal/*` reverse handlers are NOT invoked for them
  (live evidence: docs/review/live-phase2.json `fsWrites=[]`,
  `terminalCreates=0`; real-vibe-compatibility-audit.md F2 lines 644-654).
  The ACP jail / RootSet does NOT sandbox Vibe's local tools; the plugin
  must never claim otherwise. Control point = the permission bridge
  (sections 3/6) + Vibe's own permission system.
- Workspace boundary: section 5; bounds the session cwd and ACP reverse
  requests only.
- Child env: `buildChildEnv` allowlist only + explicit overrides; terminal
  children additionally drop `/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i`;
  no `MISTRAL_API_KEY`; the plugin never opens `~/.vibe`, `.env`, keyrings
  (`keytar`, `libsecret`, `secret-tool`).
- No network: no `listen()`, no `node:http(s)/net`, no exec*; spawn arg
  arrays `shell: false` only.
- Root `eslint .` ignores only `dist/node_modules/coverage`, so it WILL lint
  `opencode-plugin/**`: plugin code must pass the same root mandate rules
  (no net/http, no exec*, no @mistralai, no MISTRAL_API_KEY, no keyrings).
  `audit:mandate` scans only `src tests scripts bin`, so the plugin dir is
  outside it by placement; root deps unchanged.
- Concurrency slot prevents shared-state races; each invocation has its own
  subprocess + ACP session + object graph.

## 11. Testing plan (locked summary; details in research/testing.md)

- Root: `tests/unit/vibe-imports.test.ts` (import graph, tui AND cli),
  `tests/unit/vibe-*.test.ts` facade units, `tests/integration/*` extended
  with NEW fake-agent scenarios `conn-loss`, `late-updates`,
  `perm-during-cancel`, `multi-prompt`, `init-error` (wire specs in
  research/testing.md section 2).
- Plugin (`opencode-plugin/tests/`, own vitest, 30 s per test, temp dirs;
  per-file timeout override allowed for the server-boot loading test):
  unit tests with the mocked execute context (shape in testing.md section 5);
  fake-agent integration through the real execute path (fake-agent spawned
  read-only via `../../tests/fake-agent/fake-agent.mjs`); failure matrix
  F1-F16 (testing.md section 3); concurrency/isolation T1-T4 (T3 = failed
  createVibeAgent releases the slot); headless non-billable plugin-loading
  test in a /tmp/opencode throwaway project with full env isolation
  (`OPENCODE_CONFIG_DIR`, `OPENCODE_DB` file path, `XDG_*`), asserting
  `plugin list` shows the plugin as local and a probe plugin's
  `ctx.tool.list()` log contains exactly `delegate_to_mistral_vibe` (no
  `/api/tool` route exists in 2.4.1) and the user's global config md5 is
  unchanged. NEVER `opencode run <dir> --prompt ...` (billable); never
  `plugin add/check/update/remove` (global config writes).
- Live: non-billable diagnostics only (discovery, initialize, caps,
  session/new + session/close, shutdown). ONE manual, clearly warned live
  e2e (billable), documented in docs/opencode-plugin.md, never referenced
  from automated tests.

## 12. Install procedure (Debian WSL; written + verified at W7, EXECUTED BY THE USER)

W7 writes the instructions and a verification script
(`docs/opencode-plugin-verify.sh`); the USER runs them. Steps:

1. Build root (`npm run build`) and `opencode-plugin/` (`npm ci && npm run
   build` inside it).
2. Back up `~/.config/opencode/opencode.json` (timestamped copy).
3. Add to the global config, PRESERVING all existing keys:
   `"plugins": [{ "package": "/mnt/c/Users/Administrator/Claude_Code/opencode-acp-client/opencode-plugin", "options": { "concurrency": 1 } }]`
   (absolute dir, object form - proven live).
4. Verify headlessly with the script: `opencode plugin list` shows the
   plugin as local; probe `ctx.tool.list()` contains exactly
   `delegate_to_mistral_vibe`; `opencode debug config` shows the parsed entry.
5. Remove = restore the backup (or delete the `plugins` entry).

Windows OpenCode is out of scope. Supported version: opencode v2.4.1, V2
plugin API only.
