# Architecture - opencode-acp-client

Task T05, plan 20261123-opencode-acp-client (revision 2). Status: initial version,
finalized by T20 against the implemented tree.

Sources consolidated: `docs/research/vibe-harness.md` (T01),
`docs/research/acp-protocol.md` (T02), `docs/research/community-implementations.md`
(T03), `docs/research/tui-stack.md` (T04).

## 1. What this program is

A standalone TypeScript terminal application that acts as an ACP v1 **client** to the
official Mistral Vibe harness, `vibe-acp`, spawned as a subprocess over stdio. It is a
client plus a UI and nothing else:

- no agent loop, no tool implementations of its own, no model orchestration;
- no direct calls to any Mistral API host (enforced at build time, section 8.4);
- no reading, copying, logging or duplicating Vibe credentials (`~/.vibe`, keyring,
  `.env`, env secrets);
- no terminal multiplexing tricks: `vibe-acp` owns the protocol session, we own the
  screen.

The ACP layer (process, acp, session, state, permissions) is UI-independent and
testable headless. The TUI is a renderer over an immutable view model.

## 2. Component map (11 mandated components)

| # | Component | Directory | Owns |
|---|---|---|---|
| 1 | CLI entry / args / config | `src/cli`, `bin/` | argv parsing, mode selection (`tui` / `--check`), absolute project dir, object graph composition, exit codes |
| 2 | vibe-acp process manager | `src/process` | discovery, spawn with arg arrays, stdio pipes, stderr capture, shutdown ladder, orphan protection, startup timeout |
| 3 | ACP client | `src/acp` | SDK `client()` app, `ndJsonStream`, initialize handshake, capability ledger, typed request/notify, reverse-request registry |
| 4 | Session manager | `src/session` | `session/new` (absolute cwd), `prompt`, `cancel`, capability-gated `load`/`list`/`close`, session id bookkeeping |
| 5 | Filesystem client methods | `src/acp/fs` | `fs/read_text_file`, `fs/write_text_file` with project-root jail and symlink-safe resolution |
| 6 | Terminal client methods | `src/acp/terminal` | `terminal/create`, `output`, `wait_for_exit`, `kill`, `release`; buffered output, exit status, cleanup |
| 7 | Permission manager | `src/permissions` | pending queue, ask-first policy, option-id mapping, timeout reject, cancel-all, event stream |
| 8 | Event / state manager | `src/state` | pure `SessionUpdate` -> `ViewState` reducer, unknown-variant audit, subscription for the TUI |
| 9 | TUI | `src/tui` | Ink shell (header, input, status bar, resize) and conversation rendering (markdown, code, reasoning, tool calls, diffs) |
| 10 | Config manager | `src/config` | platform config dir independent of `~/.vibe`, schema, load/save, defaults |
| 11 | Logging / diagnostics | `src/logging` | file-only sink, levels, redaction, crash bundle assembly |

## 3. Architecture diagram

```
+--------------------------------------------------------------------------------------+
| (1) CLI ENTRY / ARGS / COMPOSITION            src/cli/**   bin/opencode-acp-client.js |
| argv: [projectDir] [--check] [--exe <path>] [--log-level <lvl>] [--help]              |
| resolve projectDir to absolute; mode = tui | check; wire the graph below; exit codes   |
+----------------+--------------------------------+-----------------------------------+
                 |                                |
                 | config load / overrides        | open log sink early (before spawn)
                 v                                v
  +-------------------------------+   +------------------------------------------------+
  | (10) CONFIG MANAGER           |   | (11) LOGGING / DIAGNOSTICS                     |
  | src/config                    |   | src/logging                                    |
  | platform config dir only:     |   | file-only sink (never fd1, never fd2-as-       |
  |  linux  $XDG_CONFIG_HOME/...  |   | protocol); level filter; redaction of env /    |
  |  macos  ~/Library/Application |   | tokens / API-key shaped strings; stderr tap    |
  |         Support/...           |   | from (2); crash bundle (versions, caps, tail)  |
  |  win32  %APPDATA%/...         |   +-----------------------+------------------------+
  | schema: exePath, extraArgs,   |                           ^
  | theme, permissions, logLevel  |                           | log records
  | NEVER opens ~/.vibe, keyring  |                           | from every module
  +---------------+---------------+                           |
                  | exePath, args, permission policy          |
                  v                                           |
  +-------------------------------+                           |
  | (2) PROCESS MANAGER           |                           |
  | src/process                   |                           |
  | discover(): config -> PATH    |                           |
  | spawn(exe, args[]) -> pipes   |                           |
  | stdout reserved for protocol  |                           |
  | stderr -> ring buffer + (11)  |                           |
  | shutdown() ladder (8.2)       |---------------------------+
  | orphan guard (8.2)            |
  +---------------+---------------+                |
                  |                               |
     stdin: NDJSON (client -> agent)  ^           | stderr
     stdout: NDJSON (agent -> client) |           v
                  v                               |
+-----------------------------------------------------------------------------------+
|  vibe-acp SUBPROCESS  (official Mistral Vibe harness, unmodified, no args required) |
|  stdin  <- JSON-RPC 2.0 requests + notifications, newline-delimited UTF-8          |
|  stdout -> JSON-RPC ONLY. Never human text, never logs, so never parsed otherwise   |
|  stderr -> diagnostics; captured by (2), written by (11), never shown as output     |
+-----------------------------------------+------------------------------------------+
                                          | bytes (NDJSON, multi-MB lines possible)
                                          v
+----------------------------------------------------------+  +---------------------+
| (3) ACP CLIENT                                  src/acp   |  | (5) FS METHODS      |
|                                                          |  | src/acp/fs          |
|  acp.client({ name })                                    |  |                     |
|    .onRequest / .onNotification  (registered handlers)   |  | fs/read_text_file   |
|    .connectWith( acp.ndJsonStream(                       |<-+ fs/write_text_file  |
|        Writable.toWeb(child.stdin),                      |  |                     |
|        Readable.toWeb(child.stdout) ) )                  |  | root-set check +    |
|                                                          |  | realpath containment|
|  - initialize: protocolVersion 1, clientCapabilities     |  | -32002 for escapes  |
|    = implemented set only, clientInfo                    |  | and missing files   |
|  - capability ledger (agent capabilities -> feature gate)|  |                     |
|  - typed request() / notify() to the agent               |  +----------+----------+
|  - reverse-request router:                               |             ^
|      fs/*            -> (5)                               |             |
|      terminal/*      -> (6)                               |             |
|      request_permission -> (7)                            |             |
|      elicitation/create -> (9) form, else -32602          |             |
|      anything else    -> -32601 (never silence)           |             |
+----+--------------------------------+--------------------+             |
     |                                |                                  |
     | session/update notifications    | handles return to (3) via SDK     |
     | (all 19 v1 variants + replay)   | handler promise                   |
     v                                v                                  |
+------------------------------+   +-----------------------------+        |
| (4) SESSION MANAGER          |   | (6) TERMINAL METHODS        |        |
| src/session                  |   | src/acp/terminal            |<-------+
|                              |   |                             |
| new(cwd absolute)            |   | terminal/create (no PTY)    |
| prompt(blocks)               |   | terminal/output (byte cap)  |
| cancel()                     |   | terminal/wait_for_exit      |
| load/list/close ONLY if the  |   | terminal/kill               |
| agent advertised them        |   | terminal/release (invalidate|
| emits AcpEvent stream        |   | + kill if running)          |
+--------------+---------------+   +-----------------------------+
               |
               | AcpEvent (sessionUpdate | promptResult | error | lifecycle)
               v
+------------------------------+   +-----------------------------+
| (8) EVENT / STATE MANAGER    |   | (7) PERMISSION MANAGER      |
| src/state                    |   | src/permissions             |
|                              |   |                             |
| reduce(ViewState, AcpEvent)  |   | queue of pending requests   |
|   -> ViewState   (pure)      |   | default: ask                |
| never throws; unknown tag -> |   | never auto-approve dangerous|
| audit list (not silent drop) |   | option ids from the agent,  |
| no import of src/tui         |   | mapped dynamically          |
| caps: bounded ring buffers   |   | timeout -> reject           |
+--------------+---------------+   | cancelAll() on session/cancel|
               |                   +--------------+--------------+
               | snapshot + subscribe               ^
               v                                   | answer(id, optionId | cancel)
+----------------------------------------------------------------------------+
| (9) TUI   src/tui   (Ink 6 + React 19)                                     |
|                                                                            |
|  shell/  header: app | agent name+version | protocol v | conn | cwd        |
|          multiline editor (Enter newline, Ctrl+Enter send, Esc cancel)     |
|          status bar: activity, session, shortcuts; resize handling         |
|  conversation/  <Static> finalized messages, live tail for streaming       |
|  shell/PermissionPrompt  inline prompt; resolves (7) without blocking      |
|                                                                            |
|  intents out: submit(text) | cancelTurn() | answerPermission() | quit()    |
+----------------------------------------------------------------------------+
```

Read the diagram as three columns: the left spine is lifecycle and configuration, the
middle column is the wire (process, ACP, session, state), the right column is the
agent-initiated work (fs, terminal, permission) plus rendering. Handlers (5)(6)(7)
return their results *up* to (3) through the SDK handler promise; there is no second
channel.

## 4. Data flow

### 4.1 Startup (interactive)

1. (1) parses argv, resolves `projectDir` to an absolute path, loads config via (10),
   opens the log file via (11).
2. (2) `discover()` resolves the executable: config `exePath` -> PATH -> known install
   locations. Failure is a user-facing diagnostic, not a crash (see `--check`).
3. (2) `spawn(exe, args[], { cwd: projectDir, stdio: ["pipe","pipe","pipe"] })`. No
   shell string, ever. stderr is drained into a ring buffer and the log.
4. (3) builds `ndJsonStream(Writable.toWeb(stdin), Readable.toWeb(stdout))` and
   registers reverse handlers before `connectWith`, so no early request can be missed.
5. (3) sends `initialize` with `protocolVersion: 1`, `clientInfo`, and only the
   capabilities actually implemented. Response is validated: a non-1 version closes the
   connection with a clear message.
6. (4) creates a session with `cwd = projectDir` (absolute). `session/list` is offered
   to the UI only if the agent advertised it.
7. (9) renders the header from the capability ledger and connection state.

### 4.2 Startup (`--check`, non-billable)

Same steps 1-5, then print negotiated protocol version, `agentInfo`, and the capability
ledger, then run the shutdown ladder. `--check` never calls `session/new`, never sends
`session/prompt`, and never creates a session. This is asserted in tests by
instrumenting the fake agent's request log.

### 4.3 Prompt turn

1. (9) submits text -> (4) `prompt(sessionId, [{type:"text", text}])`.
2. (3) streams `session/update` notifications in arrival order per session.
3. (3) forwards each update to (8) as an `AcpEvent`.
4. (8) reduces into a new immutable `ViewState`: append deltas to the streaming tail,
   upsert tool calls by `toolCallId`, replace plan blocks, record usage, patch session
   info.
5. (9) re-renders only the tail; finalized messages move into `<Static>` once and are
   never re-rendered.
6. Turn ends when the `session/prompt` promise resolves with `stopReason`. (8) marks the
   tail finalized and records the stop reason row when it is not `end_turn`.

### 4.4 Reverse request (agent -> client)

1. Agent sends `fs/read_text_file`, `terminal/create`, `session/request_permission`,
   `elicitation/create`, or an unknown method.
2. (3) dispatches to the registered handler: (5), (6), (7), (9)-form, or the default
   which returns JSON-RPC `-32601`.
3. (5)/(6) validate the path/command against the session root set *at the time of use*
   and perform the I/O; they return a typed result or throw a `RequestError` with the
   right code (`-32002` for missing file / unknown terminal, `-32602` for unadvertised
   elicitation mode).
4. (7) enqueues a `PendingPermission`, publishes it on its event stream, and awaits the
   user. On `session/cancel` it answers every pending request as `cancelled`.
5. Unanswered requests deadlock the agent, so every code path returns either a result or
   an explicit error. Handler exceptions become JSON-RPC errors, never silence.

### 4.5 Cancel

(9) `cancelTurn()` -> (4) sends `session/cancel` notification -> (7) answers all pending
permissions with `{outcome:{outcome:"cancelled"}}` -> (8) marks unfinished tool calls
cancelled -> the pending prompt resolves with `stopReason: "cancelled"`.

### 4.6 Teardown

(9) quit -> (4) `close()` for the active session if advertised -> (3) `close()`
(connection closed, pending requests rejected with a typed `ConnectionClosed` error) ->
(2) shutdown ladder -> (11) flush -> process exit.

## 5. Locked decisions

| Decision | Locked value | Justification |
|---|---|---|
| Runtime | Node >= 20, ESM (`"type":"module"`, tsconfig `NodeNext`) | verified Node 20.19.2 on the target machine; ACP SDK, ink 6 and marked are ESM-only |
| Distribution | npm package with a `bin` entry (`opencode-acp-client` -> `dist/cli/main.js`) | simplest cross-platform channel; Node SEA on v20 is experimental and CJS-main only, which conflicts with the ESM-only dependency chain |
| TUI library | `ink@^6.8.0` + `react@^19` | ink 6 declares `engines.node >= 20`; ink 7/8 require Node >= 22 |
| TUI library rejected | OpenTUI (`@opentui/core`) | `engines` are `bun >= 1.3.14` or `node >= 26.4.0` (+ `--experimental-ffi`); hard blocker on Node 20 |
| ACP SDK | `@agentclientprotocol/sdk@^2.9.1` (v1 stable root import) + peer `zod` | published 2026-11-21; modern `client()` API; legacy `ClientSideConnection` classes were removed in 2.x |
| Transport | `acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))` | no `StdioClientTransport` exists in 2.x; the SDK example uses exactly this |
| Markdown | `marked@^12` + `marked-terminal@^7` | marked-terminal 8 requires Node >= 22.12 and pairs with marked >= 13; the v7/marked 12 pair is the Node 20 combination |
| Code highlight | `emphasize@^7` (alternative: `shiki@^4.6.0`) | emphasize has no engines cap and emits ANSI via highlight.js 11; shiki is higher quality but heavier |
| Diffs | `diff@^9` | compute line diffs for `ToolCallContent {type:"diff"}` and color them ourselves |
| Tests | `vitest` (unit + integration), fake ACP agent under `tests/fake-agent` | fake agent gates all development before any real Vibe session |
| Lint | `eslint` flat config | flat config is the supported format; carries the mandate rules in 8.4 |
| Subprocess | `node:child_process` `spawn` with **arg arrays only** | no shell interpolation, no command-injection surface |

### 5.1 Dependency allowlist (T07 enforces this list)

Runtime:

| Package | Version | Why |
|---|---|---|
| `@agentclientprotocol/sdk` | `^2.9.1` | ACP v1 client, `client()` + `ndJsonStream` |
| `zod` | `^3.25.76` | required peer of the SDK (range `^3.25.76 || ^4.0.0`); lowest supported range avoids v4 migration risk in schemas we do not own |
| `ink` | `^6.8.0` | Node >= 20 compatible TUI renderer |
| `react` | `^19.0.0` | ink 6 peer requirement |
| `marked` | `^12.0.0` | markdown tokenizer compatible with marked-terminal 7 |
| `marked-terminal` | `^7.0.0` | markdown -> ANSI; `engines.node >= 16`; peer `marked >=1 <13` |
| `emphasize` | `^7.0.0` | code-block syntax highlighting to ANSI |
| `diff` | `^9.0.0` | tool-call diff rendering |

Explicitly **not** allowed: `@mistralai/*`, any LLM/HTTP SDK, `keytar`, `keyring`,
`libsecret`, any native addon, any package that opens `~/.vibe`. Everything not on the
list is rejected by the allowlist check in T07.

Dev: `typescript`, `vitest`, `eslint`, `@types/node`, `@types/react`. Exact versions are
pinned by the committed `package-lock.json` at T07; no floating ranges in `dependencies`
beyond the caret upper bounds above.

### 5.2 Rejected alternatives

- OpenTUI: better built-in markdown/code/diff widgets, but runtime floor excludes Node
  20 and it needs either Bun or `--experimental-ffi`.
- Bun as the required runtime: not installed on the target machine; optional
  `bun build --compile` remains a future extra channel only.
- Node SEA single binary: experimental on Node 20, CJS main only, conflicts with the
  ESM-only dependency chain.
- `ink-markdown`, `cli-highlight` as direct deps: unmaintained / stale.
- Reusing OpenCode internals or the community `opencode-acp-client` server bridge:
  requires the OpenCode v2 binary as UI, violating the independent-app decision.

## 6. File layout

```
opencode-acp-client/
  package.json                  name, bin, engines.node >= 20, type: module
  package-lock.json             committed; exact pins
  tsconfig.json                 strict, NodeNext, noUncheckedIndexedAccess
  eslint.config.js              flat config + no-restricted-imports (8.4)
  vitest.config.ts
  bin/
    opencode-acp-client.js      thin launcher -> dist/cli/main.js
  src/
    core/                       shared types and interfaces, no I/O
      index.ts
      acp-types.ts              re-exported subset of SDK types we depend on
      view-model.ts             ViewState / Segment / MessageEntry (section 7.8)
      errors.ts                 AppError, CapabilityError, PathEscapeError, ...
      interfaces.ts             ProcessManager, AcpClient, SessionManager, ...
      capabilities.ts           AgentFeature union + ledger types
    cli/
      main.ts                   entry: mode dispatch
      args.ts                   argv parser + usage
      check.ts                  --check flow (handshake only)
      app.ts                    composition root for TUI mode
    process/
      discover.ts               executable discovery per platform
      manager.ts                spawn / shutdown / signal handlers
      orphan-guard.ts           pdeathsig | win-job-object | stdin-eof
      stderr.ts                 stderr line capture + ring buffer
    acp/
      client.ts                 SDK client() wiring, handshake, ledger
      stream.ts                 pipe -> ndJsonStream adapter, stream limits
      handlers.ts               reverse-request registry + defaults
      fs/
        methods.ts              fs/read_text_file, fs/write_text_file
        path-guard.ts           root set + symlink-safe resolution
      terminal/
        methods.ts              terminal/create|output|wait_for_exit|kill|release
        registry.ts             terminalId -> handle map
        output.ts               byte-capped buffers, truncation, ANSI neutralization
    session/
      manager.ts                session/new, prompt, cancel, gated load/list/close
      types.ts                  SessionHandle, PromptResult, SessionEvent
    state/
      store.ts                  StateStore, subscribe, select
      reducer.ts                pure reduce(ViewState, AcpEvent)
      segments.ts               segment upsert/append helpers (pure)
      unknown.ts                unknown variant audit list
    permissions/
      manager.ts                queue, answer, timeout, cancelAll
      policy.ts                 dangerous-op classification, default ask
      types.ts                  PendingPermission, PermissionOutcome
    tui/
      types.ts                  TuiProps, TuiIntents, component prop types
      shell/
        App.tsx                 frame, header, status bar, resize
        Header.tsx
        InputBox.tsx            multiline editor + history
        StatusBar.tsx
        PermissionPrompt.tsx
      conversation/
        Conversation.tsx        <Static> list + live tail
        Message.tsx
        ToolCall.tsx
        DiffBlock.tsx
        PlanBlock.tsx
        markdown.ts             marked + marked-terminal pipeline, code highlighting
        sanitize.ts             control/escape sequence neutralization
    config/
      manager.ts                load/save, schema, defaults
      paths.ts                  platform config dir resolution
      schema.ts                 typed config schema + validation
    logging/
      logger.ts                 levels, child loggers, file sink
      redact.ts                 secret-shaped value redaction
      diagnostics.ts            crash bundle assembly
  tests/
    unit/                       one file per module; reducer covers every variant
    integration/                full flows against the fake agent
    fake-agent/                 ACP v1 agent (SDK agent API), scenario flags, README
  docs/
    architecture.md             this file
    acp-compatibility.md        method/capability matrix (T06)
    development.md              setup, scripts, fake-agent-first workflow
    troubleshooting.md          discovery/handshake/auth failure paths
    research/                   T01-T04 reports, vibe-check-output.md
    review/                     final review
```

### 6.1 Import direction (enforced by eslint `no-restricted-imports`)

```
core        <- everything            (no imports out of core)
logging     <- everything            (must not import tui, session, state)
config      <- cli, tui             (must not import tui)
process     <- cli, acp
acp         <- cli, session, permissions
session     <- cli, tui
state       <- cli, tui              (must never import tui)
permissions <- cli, tui
tui         <- cli                   (leaf: imports core, state, permissions only)
```

Hard rules: `src/state` and `src/permissions` never import `src/tui`; `src/acp` never
imports `src/tui`; nothing imports `src/cli`.

## 7. Module interfaces (signatures only)

Signatures are TypeScript declarations; no implementation is implied. All public types
live in `src/core` unless the module owns a domain type (`SessionHandle`,
`PendingPermission`, ...).

### 7.1 Process manager (component 2)

```ts
export type Platform = "linux" | "darwin" | "win32";

export interface DiscoveryProbe {
  path: string;
  exists: boolean;
  executable: boolean;
}

export interface DiscoveryResult {
  found: boolean;
  executablePath: string | null;
  source: "config" | "path" | "known-location";
  probes: DiscoveryProbe[];
  platform: Platform;
}

export interface SpawnOptions {
  executablePath: string;
  args: readonly string[];            // arg array only; never a shell string
  cwd: string;                        // must be absolute
  env: Readonly<Record<string, string | undefined>>;
  startupTimeoutMs: number;
  label: string;                      // log correlation ("vibe-acp", "fake-agent")
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  at: number;
}

export interface SpawnedProcess {
  readonly pid: number;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly exited: Promise<ExitInfo>;
  readonly startupTimedOut: boolean;
  onExit(listener: (info: ExitInfo) => void): Unsubscribe;
  onStderrLine(listener: (line: string) => void): Unsubscribe;
  stderrTail(maxLines?: number): readonly string[];
}

export interface ShutdownOptions {
  cancelFlushMs?: number;             // 250  - outstanding session/cancel window
  stdinEndWaitMs?: number;            // 1000 - graceful EOF
  termWaitMs?: number;                // 1000 - SIGTERM
  killWaitMs?: number;                // 500  - SIGKILL
  postExitDrainMs?: number;           // 250  - bounded pipe drain after exit
}

export interface ShutdownReport {
  escalated: "already-exited" | "stdin-end" | "sigterm" | "sigkill";
  exit: ExitInfo;
  orphansKilled: number;
  durationMs: number;
  pipeDrainTimedOut: boolean;
}

export type OrphanGuard =
  | { kind: "pdeathsig"; signal: "SIGTERM" }
  | { kind: "win-job-object"; killOnClose: true }
  | { kind: "stdin-eof"; note: string };

export interface OrphanGuardFactory {
  available(platform: Platform): boolean;
  install(pid: number, platform: Platform): OrphanGuard;
  release(pid: number): void;
}

export interface ProcessManager {
  discover(override?: { executablePath?: string }): Promise<DiscoveryResult>;
  spawn(options: SpawnOptions): Promise<SpawnedProcess>;
  shutdown(process: SpawnedProcess, options?: ShutdownOptions): Promise<ShutdownReport>;
  installSignalHandlers(onSignal: (signal: NodeJS.Signals) => Promise<void>): Unsubscribe;
  readonly platform: Platform;
}
```

Contract notes: `spawn` validates that `executablePath` is a resolved absolute path and
that `args` is a literal array; it never builds a command string. Platform kill: posix
spawns `detached: true` and escalates via `process.kill(-pid, sig)` so the whole group
dies; Windows escalates via `taskkill /pid <pid> /T /F`. `shutdown` is idempotent and
memoized; it never awaits pipe EOF unbounded after the child exits (bounded by
`postExitDrainMs`).

### 7.2 ACP client (component 3)

```ts
export type AgentFeature =
  | "session.load"
  | "session.list"
  | "session.resume"
  | "session.close"
  | "session.delete"
  | "session.additionalDirectories"
  | "session.systemPrompt"
  | "prompt.image"
  | "prompt.audio"
  | "prompt.embeddedContext"
  | "auth.logout";

export interface CapabilityLedger {
  protocolVersion: 1;
  agentInfo: AgentInfo;
  advertised: ClientCapabilitiesToAdvertise;
  supported: ReadonlySet<AgentFeature>;
  authMethods: readonly AuthMethod[];
  raw: AgentCapabilities;
}

export interface ClientCapabilitiesToAdvertise {
  fs: { readTextFile: true; writeTextFile: true };
  terminal: true;
  elicitation?: { form: Record<string, never> };
  plan?: Record<string, never>;
}

export interface AcpClientOptions {
  process: SpawnedProcess;
  clientInfo: { name: string; version: string; title?: string };
  capabilities: ClientCapabilitiesToAdvertise;
  handlers: ReverseRequestHandlers;
  logger: Logger;
  maxMessageBytes?: number;
  requestTimeoutMs?: number;
}

export interface ReverseRequestHandlers {
  readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse>;
  writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse>;
  terminal: TerminalHost;
  requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse>;
  elicitationCreate?: (params: ElicitationCreateRequest) => Promise<ElicitationCreateResponse>;
  unknownRequest(method: string, params: unknown): RequestError;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface AcpClient {
  start(): Promise<CapabilityLedger>;
  request<M extends AgentRequestMethod>(
    method: M,
    params: AgentRequestParams<M>,
    options?: RequestOptions,
  ): Promise<AgentRequestResult<M>>;
  notify<M extends AgentNotificationMethod>(
    method: M,
    params: AgentNotificationParams<M>,
  ): void;
  supports(feature: AgentFeature): boolean;
  events(): AsyncIterable<AcpEvent>;
  readonly status: "idle" | "starting" | "ready" | "closing" | "closed" | "failed";
  readonly ledger: CapabilityLedger | null;
  close(options?: { reason: string; flushMs?: number }): Promise<void>;
}
```

Contract notes: `ClientCapabilitiesToAdvertise` is a closed type; adding a field is the
only way to advertise a capability, and the field must be backed by a registered
handler. `elicitation.form` is absent until the form renderer exists, so the agent never
sends form elicitation; `elicitationCreate` still answers `-32602` defensively.
`plan` is advertised only because the reducer implements `plan`, `plan_update` and
`plan_removed`. `supports()` reads the ledger only - no version sniffing.

### 7.3 Session manager (component 4)

```ts
export interface SessionHandle {
  readonly sessionId: string;
  readonly cwd: string;
  readonly createdAt: number;
  readonly modes: readonly SessionMode[] | null;
  readonly configOptions: readonly ConfigOption[] | null;
  readonly resumed: boolean;
}

export interface PromptResult {
  stopReason: StopReason;               // end_turn | cancelled | max_tokens
                                        // | max_turn_requests | refusal
  usage?: Usage;
  durationMs: number;
}

export interface SessionListPage {
  sessions: readonly SessionSummary[];
  nextCursor: string | null;
}

export interface SessionManager {
  create(options: { cwd: string; additionalDirectories?: readonly string[] }): Promise<SessionHandle>;
  prompt(sessionId: string, blocks: readonly ContentBlock[]): Promise<PromptResult>;
  cancel(sessionId: string): void;
  list(options?: { cwd?: string; cursor?: string }): Promise<SessionListPage>;
  load(options: { sessionId: string; cwd: string }): Promise<SessionHandle>;
  close(sessionId: string): Promise<void>;
  setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<readonly ConfigOption[]>;
  readonly active: SessionHandle | null;
  events(): AsyncIterable<SessionEvent>;
}
```

Contract notes: `cwd` is rejected unless absolute (contract, not a runtime guess).
`list`, `load`, `close`, `setConfigOption` throw `CapabilityError` when the ledger lacks
the corresponding feature - the TUI hides those affordances when
`client.supports(...)` is false, and the manager is the second line of defense. No local
session database; Vibe's own store is authoritative and replays via `session/load`.

### 7.4 State store (component 8)

```ts
export interface StateStore {
  readonly state: ViewState;
  dispatch(event: AcpEvent): void;
  subscribe(listener: (state: ViewState) => void): Unsubscribe;
  select<T>(selector: (state: ViewState) => T): T;
}

export function initialViewState(bootstrap: UiBootstrap): ViewState;

export function reduce(state: ViewState, event: AcpEvent): ViewState;

export type AcpEvent =
  | { kind: "handshake"; ledger: CapabilityLedger }
  | { kind: "sessionUpdate"; sessionId: string; update: SessionUpdate; raw: unknown }
  | { kind: "promptResult"; sessionId: string; result: PromptResult }
  | { kind: "sessionOpened"; session: SessionHandle }
  | { kind: "sessionClosed"; sessionId: string }
  | { kind: "connection"; status: AcpClient["status"]; detail?: string }
  | { kind: "permissionQueued"; permission: PendingPermission }
  | { kind: "permissionAnswered"; id: string; outcome: PermissionOutcome }
  | { kind: "error"; error: AppError };
```

Contract notes: `reduce` is total - it never throws, has a `default` branch that records
the unknown tag in `ViewState.unknownUpdates` and leaves the rest of the state untouched.
It performs no I/O and imports nothing from `src/tui`. Text caps and ring buffers bound
memory (tool output truncated with an explicit marker, segment history capped).

### 7.5 Filesystem methods (component 5)

```ts
export interface RootSet {
  roots: readonly string[];             // absolute, realpath-normalized
  caseSensitive: boolean;
}

export interface PathGuard {
  buildRootSet(input: { cwd: string; additionalDirectories?: readonly string[] }): Promise<RootSet>;
  assertReadable(rootSet: RootSet, requestedPath: string): Promise<string>;
  assertWritable(rootSet: RootSet, requestedPath: string): Promise<string>;
  requiresConfirmation(rootSet: RootSet, resolvedPath: string): boolean;
}

export interface FsMethods {
  readTextFile(params: ReadTextFileRequest, rootSet: RootSet): Promise<ReadTextFileResponse>;
  writeTextFile(params: WriteTextFileRequest, rootSet: RootSet): Promise<WriteTextFileResponse>;
}
```

Contract notes: every method re-validates at call time (roots can change when a session
adds `additionalDirectories`). Writes create missing files but never create directories
outside the root. Escapes throw `RequestError(-32002)`; a `NUL` byte or a non-absolute
path is rejected. See section 8.1.

### 7.6 Terminal methods (component 6)

```ts
export interface TerminalHandle {
  readonly terminalId: string;
  readonly command: string;
  readonly cwd: string;
  readonly createdAt: number;
}

export interface TerminalHost {
  create(params: CreateTerminalRequest, rootSet: RootSet): Promise<CreateTerminalResponse>;
  output(params: TerminalOutputRequest): TerminalOutputResponse;
  waitForExit(params: WaitForTerminalExitRequest): Promise<WaitForTerminalExitResponse>;
  kill(params: KillTerminalRequest): Promise<Record<string, never>>;
  release(params: ReleaseTerminalRequest): Promise<Record<string, never>>;
  releaseAll(reason: string): Promise<void>;
  readonly count: number;
}
```

Contract notes: no PTY is allocated; the child is spawned with an arg array, `cwd`
inside the root set, and env filtered against the sensitive-key list. Output is held in
a byte-capped ring buffer honoring `outputByteLimit`; truncation happens on a character
boundary and sets `truncated: true`. `kill` keeps the id valid; `release` kills if
running, invalidates the id, and is idempotent. `releaseAll` runs on session close and
process shutdown.

### 7.7 Permission manager (component 7)

```ts
export type PermissionOptionId = string;   // agent-owned ids, never hardcoded

export interface PendingPermission {
  id: string;
  sessionId: string;
  toolCallId: string;
  toolCall: ToolCallUpdate;
  options: readonly PermissionOption[];
  dangerous: boolean;
  receivedAt: number;
}

export type PermissionOutcome =
  | { kind: "selected"; optionId: PermissionOptionId }
  | { kind: "cancelled" }
  | { kind: "timeout" };

export interface PermissionManager {
  request(params: RequestPermissionRequest, sessionId: string): Promise<RequestPermissionResponse>;
  answer(id: string, optionId: PermissionOptionId | "cancelled"): boolean;
  cancelAll(reason: "session-cancel" | "shutdown" | "connection-lost"): number;
  list(): readonly PendingPermission[];
  subscribe(listener: (event: PermissionEvent) => void): Unsubscribe;
  readonly defaultPolicy: "ask";
}
```

Contract notes: default is always `ask`; there is no config value that turns an
arbitrary request into an automatic allow. `dangerous` classification (write outside the
root, execution-controlling files, `rm`-class commands) forces `ask` even if a future
policy would auto-approve reads. Timeout answers with the agent's reject option when one
is offered, otherwise `{outcome:{outcome:"cancelled"}}`; `cancelled` is treated as deny
by vibe-acp. Option ids and kinds are read from the request, never from a fixed list.

### 7.8 Config manager (component 10)

```ts
export interface ConfigPaths {
  configDir: string;                    // platform dir, never inside ~/.vibe
  configFile: string;
  logDir: string;
  cacheDir: string;
}

export interface AppConfig {
  exePath: string;                      // default "vibe-acp"
  extraArgs: readonly string[];
  theme: "auto" | "dark" | "light";
  permissionPolicy: "ask";              // only "ask" is valid today
  logLevel: LogLevel;
  startupTimeoutMs: number;
  requestTimeoutMs: number;
}

export interface ConfigManager {
  paths(): ConfigPaths;
  load(overrides?: Partial<AppConfig>): Promise<AppConfig>;
  save(config: AppConfig): Promise<void>;
  validate(candidate: unknown): AppConfig;   // throws ConfigError with field path
  readonly origins: Readonly<Record<keyof AppConfig, "default" | "file" | "cli">>;
}
```

Contract notes: `paths()` is a pure function of `process.env` and `process.platform`;
it never resolves anything under `~/.vibe`, never reads `.env` files, never touches a
keyring. Unknown keys are a validation error (fail closed), not a warning.

### 7.9 Logger (component 11)

```ts
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
  flush(): Promise<void>;
  readonly destination: string;         // absolute log file path
}

export interface Redactor {
  redact(value: unknown): unknown;      // strings, arrays, plain objects
  readonly patterns: readonly RegExp[];
}
```

Contract notes: the only sink is a file under `ConfigPaths.logDir`; the logger holds no
reference to `process.stdout` or fd 1 and refuses to write there even if asked. Every
record passes through `Redactor` (env-like keys, `*_KEY`, `*_TOKEN`, `Bearer ...`,
`sk-...`, `Authorization` headers). The crash bundle contains versions, capability
ledger, last N log lines, child stderr tail - never environment dumps.

### 7.10 TUI boundary (component 9)

```ts
export interface TuiIntents {
  submit(text: string): void;
  cancelTurn(): void;
  answerPermission(id: string, outcome: PermissionOptionId | "cancelled"): void;
  resize(columns: number, rows: number): void;
  quit(): Promise<void>;
}

export interface TuiProps {
  store: StateStore;
  permissions: PermissionManager;
  intents: TuiIntents;
  config: AppConfig;
}

export interface TuiBootstrap {
  appName: string;
  version: string;
  projectDir: string;
  supportsPlan: boolean;
}
```

The TUI reads `useSyncExternalStore(store.subscribe, () => store.state)` and never calls
the ACP client directly; all writes go through `intents`. `main.ts` owns the intent
implementations.

### 7.11 CLI entry (component 1)

```ts
export interface CliOptions {
  projectDir: string;                   // resolved absolute
  mode: "tui" | "check";
  exePathOverride?: string;
  logLevelOverride?: LogLevel;
  help: boolean;
  version: boolean;
}

export interface CliRunResult {
  exitCode: 0 | 1 | 2 | 3;              // ok | runtime failure | usage error | not installed
  summary: string;                      // one line for --check, stderr for failures
}

export function parseArgs(argv: readonly string[]): CliOptions;      // throws UsageError
export function usageText(toolVersion: string): string;
export function run(options: CliOptions, deps: RuntimeDeps): Promise<CliRunResult>;
```

`RuntimeDeps` bundles the injectable constructors (process manager, config, logger,
client factory, TUI bootstrap) so `--check` and the TUI run the same wiring with a fake
agent in tests.

## 8. View-model contract (state <-> TUI)

This is the frozen boundary that lets T14 (shell) and T15 (conversation) work in
parallel.

```ts
export type SegmentKind =
  | "text" | "reasoning" | "toolcall" | "diff" | "plan" | "error" | "notice" | "unknown";

export interface SegmentBase {
  readonly id: string;            // stable across updates
  readonly kind: SegmentKind;
  readonly finalized: boolean;    // false only while inside the streaming tail
}

export interface TextSegment extends SegmentBase {
  readonly kind: "text";
  readonly text: string;
  readonly truncated: boolean;
}

export interface ReasoningSegment extends SegmentBase {
  readonly kind: "reasoning";
  readonly text: string;
}

export interface ToolCallSegment extends SegmentBase {
  readonly kind: "toolcall";
  readonly toolCallId: string;
  readonly title: string;
  readonly name: string | null;
  readonly toolKind: ToolKind;                 // read|edit|delete|move|search|
                                               // execute|think|fetch|switch_mode|other
  readonly status: ToolCallStatus;             // pending|in_progress|completed|failed
  readonly locations: readonly ToolCallLocation[];
  readonly rawInput: unknown;
  readonly outputExcerpt: string;              // capped
  readonly terminalId: string | null;
}

export interface DiffSegment extends SegmentBase {
  readonly kind: "diff";
  readonly toolCallId: string;
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly added: number;
  readonly removed: number;
}

export interface PlanEntry {
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly priority: "low" | "medium" | "high";
}

export interface PlanSegment extends SegmentBase {
  readonly kind: "plan";
  readonly entries: readonly PlanEntry[];
}

export interface ErrorSegment extends SegmentBase {
  readonly kind: "error";
  readonly code: number | null;                // JSON-RPC code when known
  readonly message: string;
  readonly fatal: boolean;
}

export interface NoticeSegment extends SegmentBase {
  readonly kind: "notice";
  readonly severity: string;                   // open enum, preserved verbatim
  readonly title: string;
  readonly description: string | null;
}

export interface UnknownSegment extends SegmentBase {
  readonly kind: "unknown";
  readonly tag: string;
  readonly raw: unknown;                       // preserved, never re-parsed
}

export type Segment =
  | TextSegment | ReasoningSegment | ToolCallSegment
  | DiffSegment | PlanSegment | ErrorSegment | NoticeSegment | UnknownSegment;

export type MessageRole = "user" | "agent" | "thought" | "system";

export interface MessageEntry {
  readonly id: string;                         // agent messageId, or "local:<n>"
  readonly role: MessageRole;
  readonly segments: readonly Segment[];
  readonly stopReason: StopReason | null;
  readonly createdAt: number;
}

export interface ConversationView {
  readonly finalized: readonly MessageEntry[]; // append-only -> Ink <Static>
  readonly tail: MessageEntry | null;          // at most one streaming entry
}

export interface ViewState {
  readonly connection: {
    status: "idle" | "starting" | "initializing" | "ready" | "closing" | "closed" | "failed";
    detail: string | null;
  };
  readonly agent: AgentInfo | null;
  readonly protocolVersion: 1 | null;
  readonly capabilities: CapabilityLedger | null;
  readonly projectDir: string;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: string | null;
  readonly sessionTitle: string | null;
  readonly conversation: ConversationView;
  readonly toolCalls: Readonly<Record<string, ToolCallSegment>>;
  readonly plan: readonly PlanEntry[];
  readonly permissions: readonly PendingPermission[];
  readonly commands: readonly AvailableCommand[];
  readonly configOptions: readonly ConfigOption[];
  readonly usage: Usage | null;
  readonly lastStopReason: StopReason | null;
  readonly unknownUpdates: readonly { tag: string; at: number }[];
  readonly errors: readonly ErrorSegment[];
}

export interface UiBootstrap {
  projectDir: string;
  appName: string;
  version: string;
}
```

Invariants the reducer guarantees (T11 tests them, T14/T15 rely on them):

1. `finalized` is append-only; an existing entry object is never mutated.
2. At most one message has `finalized: false`, and it lives only in `tail`.
3. Segment `id` is stable: text chunks append to the same segment id per `messageId`,
   tool calls key on `toolCallId`, diffs key on `toolCallId` + path.
4. Every segment is JSON-serializable: no functions, no class instances, no `Date`.
5. Unknown data is preserved, never dropped: unknown tags land in `unknownUpdates`, and
   an `unknown` segment renders a one-line, inert placeholder.
6. Length is bounded: tool output and text are capped with `truncated: true`; finalized
   history keeps the last N messages (configurable) and the log keeps the rest.
7. `stopReason` is recorded on the message, and non-`end_turn` stops also produce a
   system entry row so the user sees why the turn ended.

## 9. Security boundaries

### 9.1 Path validation (components 5, 6)

- Roots are the session `cwd` plus any `additionalDirectories`, each resolved with
  `fs.realpath` at session creation and re-checked at each use.
- Requested path -> must be absolute -> `realpath` of the deepest existing ancestor ->
  the resulting path must equal a root or start with `root + sep`. Comparison is
  case-insensitive on win32/darwin, case-sensitive elsewhere.
- Symlinks are resolved *before* the containment check; a symlink inside the root that
  points outside is rejected (`-32002`). A write whose parent does not exist is checked
  against its nearest existing ancestor and refuses to create directories.
- NUL bytes, relative paths and paths on another volume are rejected.
- Writes to execution-controlling files (`.git/hooks/*`, `package.json` scripts,
  shell rc files, `.vibe/config.toml`, anything under a `.vibe` or `.agents` config dir)
  require an explicit permission prompt even when inside the root.
- Terminal `cwd` uses the same guard; `command` and `args` come as an array and are
  spawned without a shell, so agent text cannot inject shell syntax.

### 9.2 Subprocess lifecycle (component 2)

- stdout carries protocol only. Nothing in this codebase writes to `child.stdin` outside
  the NDJSON stream, and nothing writes human text to our own stdout while the TUI owns
  the terminal except through Ink.
- Shutdown ladder, in order: (1) flush an outstanding `session/cancel` for `cancelFlushMs`;
  (2) `child.stdin.end()` - the documented cross-platform stop signal for vibe-acp;
  (3) wait `stdinEndWaitMs`; (4) SIGTERM to the process group, wait `termWaitMs`;
  (5) SIGKILL to the process group, wait `killWaitMs`. Idempotent, memoized.
- posix: `detached: true` + `process.kill(-pid, sig)` kills the whole group, so shells
  and other descendants of the agent die too. Windows: `taskkill /pid <pid> /T /F`.
- Orphan guard is layered: stdin EOF (a dead client's pipe closes, and vibe-acp exits
  when its client stops), plus `prctl(PR_SET_PDEATHSIG)` on Linux and a Job object with
  kill-on-close on Windows where the platform hook is available; macOS falls back to EOF
  plus signal handlers. `SIGINT`/`SIGTERM`/`SIGHUP` and `uncaughtException` all route
  through the same shutdown.
- After child exit, pipes are drained for at most `postExitDrainMs`; descendants may hold
  them open and the client must not hang on EOF.
- Startup timeout (`startupTimeoutMs`) covers spawn-to-initialize-response; expiry is a
  typed failure that still runs the shutdown ladder.

### 9.3 Credential isolation (components 2, 10, 11)

- The client never opens `~/.vibe`, `~/.vibe/.env`, `~/.vibe/logs`, any keyring API, or
  any OS secret store. Vibe manages its own credentials; auth problems are surfaced as
  an instruction to run the official Vibe setup (`vibe --setup` / `vibe-acp --setup`),
  never by us prompting for or storing a key.
- Child env = inherited parent env plus explicitly configured `extraArgs`-level options.
  No key is injected. A `MISTRAL_API_KEY` already present in the parent environment is
  inherited by the child and never read, copied, or logged by us.
- The logger redacts before serializing; the crash bundle has no env dump. Tests plant a
  decoy `~/.vibe/.env` under a temp `HOME` and assert it is never opened.

### 9.4 No network, no direct Mistral API

- No server: the program never calls `listen()`, never opens a port, never serves HTTP or
  WebSocket. Integration tests assert no listening socket is created.
- No direct Mistral API usage: no `@mistralai/*` import, no `api.mistral.ai` or other
  `mistral.ai` API host, no API-key handling. Enforced at build time by
  (a) the dependency allowlist in `package.json` (T07), (b) eslint flat config with
  `no-restricted-imports` banning `@mistralai/*`, credential/keyring modules and raw
  LLM SDKs, and (c) `npm run audit:mandate`, which greps the source tree for forbidden
  hosts, key usage and `~/.vibe` reads and exits non-zero on any hit (plan revision 2,
  critic F4). T21 re-runs all three.
- `--check` performs the initialize handshake only: no `session/new`, no
  `session/prompt`. The fake agent records every request so tests can prove zero prompts.

### 9.5 Untrusted agent output

All agent-authored strings, paths, URIs and terminal output are untrusted. Markdown is
rendered from plain text (no HTML, no link auto-open), ANSI/control sequences are
neutralized before rendering (`src/tui/conversation/sanitize.ts`, also applied to terminal
output), and no agent string ever reaches a shell.

## 10. Protocol notes (ACP v1 + vibe-acp)

- **Version.** Always send `protocolVersion: 1`. vibe-acp ignores the requested version
  and answers `1`; a non-1 answer is a hard failure that closes the connection with the
  "agent requires protocol vX" message. Never send or import v2 (`experimental/v2`).
- **Client capabilities.** Advertise the implemented set only, and treat every field as a
  promise: `fs.readTextFile`, `fs.writeTextFile`, `terminal: true`, `plan` (reducer
  implements `plan_update`/`plan_removed`). `elicitation.form` stays off until a complete
  form renderer exists; `session.notices`, `session.compaction` and `subagents` stay off.
  With `fs`/`terminal` advertised and implemented, file and shell actions arrive as
  reverse requests; if they were not advertised the harness executes them itself, which
  would bypass our path guard - so they are implemented and advertised together.
- **Agentable requests we register.** `session/update` (notification),
  `session/request_permission`, `fs/read_text_file`, `fs/write_text_file`,
  `terminal/create|output|wait_for_exit|kill|release`, `elicitation/create` (present only
  when advertised), plus `onNotification("*")` for unknown `_`-prefixed methods. Unknown
  requests get `-32601`; unadvertised elicitation modes get `-32602`.
- **Closed update union.** In the v1 stable SDK, `SessionUpdate` is a closed union: an
  unknown `sessionUpdate` tag fails zod parsing inside the SDK router, which logs and
  drops the notification - it never reaches our handlers. Our state store therefore adds
  its own layered fallback: `reduce` has a total `default` branch (records the tag in
  `unknownUpdates`, leaves state intact) so a future SDK/bridge that does deliver an
  unknown variant cannot crash the UI. Extensions delivered as unknown *methods* do reach
  `onNotification("*")` and are logged and ignored.
- **Session replay.** `session/load` requires `agentCapabilities.loadSession` (vibe
  advertises it) and replays the full history as `session/update` notifications before
  responding. Replayed updates go through the same reducer; the UI marks the session as
  being hydrated and does not treat the burst as new output. Unknown session id ->
  `-32602`.
- **Capability gating.** `session/load`/`list`/`resume`/`close`/`delete` are called only
  when the corresponding agent capability is present; absence degrades to new sessions
  only, never to a hardcoded call. `-32002` on close/delete is success (the SDK maps it).
- **Permission option ids.** Options come from the agent and are rendered dynamically.
  vibe-acp offers `allow_once`, `allow_always`,
  `allow_always_permanent`/`allow_permanent_exact`/`allow_permanent_directory_recursive`,
  `allow_session_exact`/`allow_session_directory_recursive`, `reject_once`. The client
  answers `{outcome:{outcome:"selected", optionId}}` and never invents an id; a cancelled
  outcome means deny (vibe initializes the decision to DENY), so `cancelled` and timeout
  are safe defaults.
- **Stop reasons.** `end_turn`, `cancelled`, `max_tokens`, `max_turn_requests`,
  `refusal`. Only `end_turn` is silent; the others render a system row. JSON-RPC errors
  (`-32000` unauthenticated, `-32800` cancelled, `-31001`..`-31008` harness errors) are
  typed, user-presentable failures; `-32800` is not an error banner.
- **Session cancel.** `session/cancel` is a notification; the pending prompt resolves with
  `stopReason: "cancelled"`. Pending permission requests are answered `cancelled` and
  unfinished tool calls are marked cancelled in state.
- **Message size.** Readiness for multi-MB NDJSON lines (base64 images; the Python SDK
  buffer is 50 MB) is configured via `maxMessageBytes`; terminal output relies on
  `outputByteLimit` truncation instead of huge messages. Arrays/batches are never sent.

## 11. Extension points and non-goals

Non-goals: own agent loop, tool implementations, model routing, prompt history storage,
session database, plugin API, multi-agent fan-out, network transports (HTTP/WS), ACP v2,
OAuth or credential handling, auto-approval of anything.

Extension points that do not break the layout: additional read-only reverse-request
handlers registered through `ReverseRequestHandlers`; new `Segment` kinds added to the
view model (TUI renders unknown kinds as inert placeholders); `_`-prefixed agent
extension methods surfaced through the `onNotification("*")` log path; a future
packaging channel (`bun build --compile`) that leaves `src/` untouched.

## 12. Open questions resolved by earlier tasks

| Question | Resolution | Source |
|---|---|---|
| Does vibe-acp need a TTY? | No. It speaks ACP on piped stdout; logs go to files | T01 section 3 |
| Which protocol version? | 1, always; the agent ignores the request and answers 1 | T01 section 6 |
| Which TUI library on Node 20? | Ink 6; OpenTUI is runtime-blocked | T04 section 8 |
| Which SDK API? | `client()` + `ndJsonStream`; no connection classes in 2.x | T02 section 2 |
| Where do sessions live? | Vibe's own store; use `session/list` + `session/load`, no local DB | T01 section 11 |
| Why not OpenCode internals? | Its TUI needs the OpenCode binary; independent app mandated | T03 section 4.2 |
