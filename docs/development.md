# Development

How to build, test and change opencode-acp-client.

## Setup

Requirements: Node.js >= 20 (verified 20.19.2) and npm (verified 9.2.0). Bun is
not required and not supported as the runtime. The real Vibe harness is not
needed for development or tests.

```sh
npm ci            # reproducible install from package-lock.json
npm run build
npm run typecheck
npm run lint
npm run unit
npm run integration
npm run audit:mandate
```

`npm install` works too when you intend to update the lockfile.

## Scripts

| Script | Command | Purpose |
|---|---|---|
| `npm run build` | `tsc -p tsconfig.build.json` | emit `dist/` (declarations + source maps) |
| `npm run typecheck` | `tsc --noEmit` | strict type check of `src/` and `tests/` |
| `npm run lint` | `eslint .` | flat config + mandate rules |
| `npm run unit` | `vitest run tests/unit` | headless unit tests |
| `npm run integration` | `vitest run tests/integration` | flows against the fake agent |
| `npm test` | `npm run unit && npm run integration` | both, sequentially |
| `npm run diagnostics` | `node dist/cli/main.js --check` | real harness diagnostic (needs vibe-acp) |
| `npm run audit:mandate` | `node scripts/audit-mandate.mjs` | source scan + dependency/ESM/engines audit |
| `npm run dev` | `npm run build && node dist/cli/main.js` | build and run the app |
| `npm run clean` | `rm -rf dist` | remove build output |

`npm run dev` with no project directory opens the current directory. Pass
arguments after `--`: `npm run dev -- /path/to/project`.

## Project layout

```
src/core/         shared types and pure helpers (no I/O, no tui imports)
src/process/      discovery, spawn, stderr capture, shutdown, tree kill
src/acp/          SDK client, reverse-request registry, fs, terminal, path jail
src/session/      session lifecycle, prompt, cancel, gated load/list/close
src/state/        pure reducer, segment caps, state store
src/permissions/  ask-first queue, policy, timeout
src/tui/          Ink shell and conversation renderers
src/config/       platform paths, strict schema, config.json load/save
src/logging/      file-only logger and redactor
src/cli/          argv parsing, --check, entry point, Ink root
src/app.ts        composition root and teardown order
tests/unit/       one file per module
tests/integration/ end-to-end flows through the fake agent
tests/fake-agent/ deterministic ACP v1 agent (see its README)
```

The full design and module contracts are in `docs/architecture.md`.

## Fake-agent-first workflow

Every development step runs against `tests/fake-agent/fake-agent.mjs` before
any real harness is touched. It is plain ESM JavaScript, needs no build, has no
network or credentials and is deterministic. Scenario selection is argv-only.

```sh
node tests/fake-agent/fake-agent.mjs --scenario stream
node tests/fake-agent/fake-agent.mjs --scenario permission --scenario log-requests
```

Useful scenarios: `stream`, `permission`, `fs`, `fs-escape`, `terminal`,
`cancel`, `error`, `crash`, `unknown-update`, `no-caps`, `auth-required`,
`log-requests`. See `tests/fake-agent/README.md` for exact behavior.

Logging and assertions:

| Variable | Effect |
|---|---|
| `FAKE_AGENT_LOG` | append every dispatched request/notification as JSONL: `{"kind":"recv","method":"...","id":...}` |
| `FAKE_AGENT_LOG_RESET` | `1` truncates the log at startup |
| `FAKE_AGENT_EVENTS` | JSONL behaviour events: session_new/close/cancel, permission_outcome, fs_read_ok/error, fs_write_ok/error, terminal_created/exit/killed, unknown_notification |
| `FAKE_AGENT_FS_PATHS` | extra absolute paths for the `fs-escape` scenario (symlink tests) |

Run the diagnostic against the fake agent without touching the real harness:

```sh
node dist/cli/main.js --check --vibe-acp tests/fake-agent/fake-agent.mjs
```

Note: the client gives the child an allowlisted environment, so
`FAKE_AGENT_LOG` / `FAKE_AGENT_EVENTS` exported in your shell are not forwarded
to the agent through `--check`. Direct fake-agent runs inherit them normally;
integration tests pass them explicitly through the spawn options
(`tests/integration/helpers/`).

The real harness is used only for `--check` or an interactive session the user
explicitly authorized. Never send a model prompt in tests or automation.

## Writing tests

- Unit tests live in `tests/unit/*.test.ts` and import modules directly.
  Inject dependencies (clock, filesystem, process manager, fetch-free) instead
  of using the network. Use temp directories and delete them in `afterEach`.
- Integration tests live in `tests/integration/*.test.ts`. They spawn the fake
  agent with `stdio: ["pipe","pipe","pipe"]`, set `FAKE_AGENT_LOG` /
  `FAKE_AGENT_EVENTS` to temp files, and assert protocol behavior plus process
  cleanup. Reuse the helpers in `tests/integration/helpers/`.
- Add a fake-agent scenario when a new protocol path needs a peer. Scenarios
  are selected by `--scenario`; request logging is additive.
- Timeouts are 30 s (`vitest.config.ts`). Keep tests independent; the suites run
  sequentially via `npm test`.
- Assert no orphan: after a flow, the agent process must exit; the `crash`
  scenario and the client-crash test cover the negative path.
- Keep stdout free of debug output. Diagnostics go to the log file or stderr;
  the ACP channel is protocol only.

## Coding rules

- TypeScript strict mode, ESM (`NodeNext`), no CommonJS. Avoid `any`; the
  recommended `@typescript-eslint` rules flag it. Use `unknown` plus narrowing.
- ASCII only in source, docs and test output. No emoji or smart punctuation.
- Spawn with argument arrays and `shell: false`. `exec`, `execSync`,
  `execFile`, `execFileSync` and shell strings are forbidden.
- No network modules (`http`, `https`, `net`), no `listen()`, no direct Mistral
  API, no `@mistralai/*` imports, no API-key reads, no keyring or `~/.vibe`
  access. `npm run audit:mandate` and ESLint enforce this.
- Never write human text to stdout in TUI mode; logs go to the file logger.
- Respect import direction: `core` and `logging` import nothing higher;
  `state`, `permissions` and `acp` never import `tui`; nothing imports `cli`.
- Every reverse request gets an answer: a result or an explicit JSON-RPC error.
- Bound everything: output buffers, text segments, stderr tail, log size,
  pending permission history.
- Update `docs/architecture.md` when an implemented contract changes.

## Git workflow

- One commit per task on `main`, conventional prefix (`feat:`, `fix:`,
  `test:`, `docs:`), message describes the behavior, not the file list.
- Before committing run the gates: `npm run build && npm run typecheck &&
  npm run lint && npm run unit && npm run integration && npm run
  audit:mandate`.
- Keep `package-lock.json` committed. Do not add dependencies outside the
  allowlist in `scripts/audit-mandate.mjs`.
- Docs-only changes still run `npm run lint` (Markdown is not linted, but the
  tree must stay clean) and `npm run audit:mandate` (it scans `.md` files under
  `src/`, `tests/`, `scripts/` and `bin/`).

## Known local caveats

- The suite is timing-sensitive. On 2026-11-23 in this container, `npm run unit`
  reported three failures in `tests/unit/tui-shell.test.tsx` (Ink raw-mode
  keyboard timing) and `npm run integration` had one `initialize` timeout in
  `tests/integration/acp.test.ts` under load. Re-run a failing file alone
  before investigating; a reproducible failure is a real bug.
- `dist/cli/main.js` keeps the `#!/usr/bin/env node` line from
  `src/cli/main.ts` (restored in `1faafea`), so `npm link` / `npm i -g .` work
  on POSIX after `npm run build`. Without a global install use
  `node dist/cli/main.js` or `node bin/opencode-acp-client.js`.
- No live model prompt has been run against the real harness.
