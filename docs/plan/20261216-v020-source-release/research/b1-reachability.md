# T03 / W3-B1: reachability of the 16 provider production advisories

Plan: `docs/plan/20261216-v020-source-release/plan.yaml` task T03.
Source finding: `docs/Independent audit opencode-acp-client.md` B1 (lines 34-39): 16 advisories
(15 moderate, 1 high), all via `@opencode/plugin`; the audit explicitly did not prove reachability.
Scope of this trace: `opencode-vibe-provider` production code only (`src/**`, built `dist/**`,
`package.json`, `package-lock.json`). Static analysis + `npm audit` only. No dependency, lockfile
or source edit; no `npm audit fix` / `--force`; no model prompt was sent.

## Verdict

**CONFIRMED UNREACHABLE** (three-state verdict: confirmed unreachable / unproven / reachable).

DEC-3 is NOT triggered. No reachable path exists from `opencode-vibe-provider/src` into any of the
16 flagged packages - not tar (high), not glob, not minimatch, not the @npmcli/pacote/sigstore
subtree. The vulnerable modules are installed under `node_modules/` but are never imported by any
module the provider executes.

Coverage statement (why this is "confirmed unreachable" and not "unproven"): every bare import
specifier in `opencode-vibe-provider/src/**` (all `.ts`/`.mjs`, static and dynamic) was enumerated,
the built `dist/index.js` transitive closure (28 files) was computed, and for each external package
actually imported, the exact `exports` entry the provider resolves was traced to its transitive local
import closure. That coverage is complete for the provider package; see "Boundary" for the one
explicit limit.

## Commands and versions used

Run 2026-12-16 on the host environment (Linux), repo root `/mnt/c/Users/Administrator/Claude_Code/opencode-acp-client`:

- `node --version` -> **v20.19.2**; `npm --version` -> **9.2.0**
  (note: the provider's `engines` require Node >= 22.19.0 to *run*; `npm audit` is registry
  metadata only and resolved the same lockfile on Node 20.19.2).
- `cd opencode-vibe-provider && npm audit --omit=dev` -> exit 1, **16 vulnerabilities: 15 moderate, 1 high, 0 low/info/critical** (`metadata.vulnerabilities` of the `--json` output).
- `cd opencode-vibe-provider && npm audit --omit=dev --json` -> full advisory list (raw saved to `/tmp/opencode/audit.json` during the trace).
- `cd .. && npm audit --omit=dev` (root package) -> **found 0 vulnerabilities**.
- `package-lock.json` inspected read-only for resolved versions.

## Audit summary (npm audit --omit=dev, opencode-vibe-provider)

Dependency chain reported by npm (audit JSON `effects`): every one of the 16 hangs off
`@opencode/util`, which is a declared dependency of `@opencode/plugin`:

`@opencode/plugin` -> `@opencode/util` -> {`@npmcli/arborist`, `@npmcli/config`, `glob`, `minimatch`, `pacote`} -> {`@npmcli/map-workspaces`, `@npmcli/metavuln-calculator`, `npm-packlist`, `ignore-walk`, `sigstore` -> `@sigstore/tuf` -> `tuf-js` -> `@tufjs/models`, `tar` (via pacote)}.

`glob`'s only parent in this tree is `@opencode/util` (`effects: ["@opencode/util"]`); `minimatch`'s
parents are `@npmcli/arborist`, `@npmcli/map-workspaces`, `@tufjs/models`, `glob`, `ignore-walk` -
all inside the `@opencode/util` subtree; `tar` is reached via `pacote` <- `@npmcli/metavuln-calculator`
<- `@opencode/util`.

| package | severity | vulnerable range | resolved (lock) | fix |
|---|---|---|---|---|
| tar | **high** (21 GHSAs, incl. symlink-containment escapes in extraction, PAX header injection, OOM/DoS) | <=8.0.1 | 7.5.24 | fix available (not run) |
| glob | moderate (3 GHSAs: AbortSignal bypass, `ignore` braceExpandMax, absolute-ignore bypass) | <=14.0.5 | 13.0.5 | **no fix** |
| minimatch | moderate (2 GHSAs: globparts amplification DoS, `escape()` differential) | 7.0.0 - 11.0.7 | 10.2.5 | **no fix** |
| @npmcli/arborist | moderate | >=6.2.6 | 9.4.0 | fix available |
| @npmcli/config | moderate | 9.0.0 - 11.0.0-pre.3 | 10.8.1 | fix available |
| @npmcli/map-workspaces | moderate | 3.0.3 - 6.0.0 | 5.0.3 | fix available |
| @npmcli/metavuln-calculator | moderate | 8.0.0 - 9.0.3 | 9.0.3 | fix available |
| @opencode/plugin | moderate | * | **2.5.1** (lock; satisfies `^2.0.0`) | **no fix** |
| @opencode/util | moderate | * | 2.5.1 | **no fix** |
| @sigstore/tuf | moderate | <=4.0.2 | 4.0.2 | fix available |
| @tufjs/models | moderate | 1.0.1 - 5.0.2 | 4.1.0 | fix available |
| ignore-walk | moderate | 6.0.2 - 9.0.0 | 8.0.0 | fix available |
| npm-packlist | moderate | 8.0.1 - 10.0.4 | 10.0.4 | fix available |
| pacote | moderate | 17.0.2 - 21.5.3 | 21.5.1 | fix available |
| sigstore | moderate | 1.6.0 - 4.1.1 | 4.1.1 | fix available |
| tuf-js | moderate | 1.1.2 - 6.0.2 | 4.1.0 | fix available |

Provider production dependencies (`opencode-vibe-provider/package.json`): `@opencode/client` 2.5.1
(lock 2.5.1), `@opencode/plugin` ^2.0.0 (lock **2.5.1**), `opencode-acp-client` file:..
(`@ai-sdk/provider` is a devDependency and type-only in src, see below).

## Call-site trace (file:line evidence from opencode-vibe-provider/src)

Complete enumeration of bare (non-relative, non-`node:`) import specifiers in
`opencode-vibe-provider/src/**`:

- `@opencode/plugin` - `src/index.ts:26` (`import { Plugin }`), `src/publish.ts:8` (`import { Model, Provider }`)
- `@opencode/client` - `src/form-service.ts:21` (`import { isFormNotFoundError, OpenCode }`)
- `@opencode/client/service` - `src/form-service.ts:22` (`import { Service }`)
- `opencode-acp-client/vibe` - facade (root package)
- `@ai-sdk/provider` - `src/usage.ts:17`, `src/language-model.ts:13-19`, `src/prompt.ts:13-15`, `src/sessions.ts:40-42`, `src/stream.ts:16-19`, `src/language-model.ts:193` - all `import type` / type-position dynamic import; tsc elides them, and `grep -r "@ai-sdk/provider" dist --include="*.js"` returns **zero** runtime references. It is also a devDependency, not production.

A targeted scan for `from "@npmcli/..." | "tar" | "glob" | "minimatch" | "@opencode/util"` over all of
`src/**` returns **no matches** - the provider never imports any flagged package directly.

Runtime call sites into the two `@opencode` packages:

- `src/index.ts:114` - `Plugin.define({ ... })`. Resolved entry: `@opencode/plugin` `.` export ->
  `node_modules/@opencode/plugin/dist/promise/index.js`, whose transitive local closure is exactly
  `{dist/promise/index.js, dist/promise/plugin.js}`; `plugin.js:1-3` is
  `export function define(plugin) { return plugin; }` - an identity function. The same entry
  re-exports `Model`/`Provider` from `@opencode/schema/model` and `@opencode/schema/provider`
  (`dist/promise/index.js:13-14`).
- `src/publish.ts:95` - `Provider.Info.empty(Provider.ID.make(PROVIDER_ID))`;
  `src/publish.ts:127-129` - `Model.Info.default(Provider.ID.make(...), Model.ID.make(...))`.
  These are zod/effect brand/schema constructors from `@opencode/schema`.
- `src/form-service.ts:138` - `isFormNotFoundError(cause)`; `src/form-service.ts:219` -
  `OpenCode.make({...})`; `Service` from `@opencode/client/service`.
- Built-output check: transitive closure of `opencode-vibe-provider/dist/index.js` (28 files, static
  + dynamic imports) has bare specifiers exactly
  `{"@opencode/client", "@opencode/client/service", "@opencode/plugin", "opencode-acp-client/vibe"}`.
  `src/bridge.mjs:34-36` imports only `node:fs`, `node:net`, `node:process`. No `createRequire`
  anywhere in src/dist.

Entry-closure evidence inside the dependencies (exact subpath entries the provider resolves):

- `@opencode/plugin@2.5.1` root `.` -> `dist/promise/index.js` -> closure {`index.js`, `plugin.js`}
  -> bare imports only `@opencode/schema/*`. The **only** files in `@opencode/plugin/dist` that
  reference `@opencode/util` are `dist/host.js:5` (`@opencode/util/runtime-import`) and
  `dist/source.js:4` (`@opencode/util/hash`), exposed via the `./host` subpath export
  (`exports["./host"] -> ./dist/host.js`). The provider imports only the root `.`, never `./host`,
  so `@opencode/util` is never loaded from the provider's tree.
- `@opencode/schema@2.5.1` dist: bare imports only `effect`, `effect/encoding`
  (deps: `@standard-schema/spec` 1.1.0, `effect` 4.1.0); `effect@4.1.0` has **zero** dependencies.
- `@opencode/client@2.5.1` (`.` -> `dist/promise/index.js`, `./service` -> `dist/promise/service.js`)
  and `@opencode/protocol@2.5.1` dist: a full grep of their `dist/**/*.js` for
  `@opencode/util | @npmcli | "tar" | "glob" | "minimatch" | pacote` returns **no matches** - these
  packages cannot load the flagged subtree at all. Their bare imports are `effect*`, `node:*`,
  `@opencode/schema/*`, `@opencode/protocol/*`, `solid-js` (solid subpath only; not flagged by any
  advisory).
- `opencode-acp-client` (root, `file:..`): production deps `@agentclientprotocol/sdk`, `diff`, `zod`;
  root `npm audit --omit=dev` = **0 vulnerabilities**; `src/vibe` bare imports are only those three
  plus node builtins.

## Per-advisory verdicts (tar high + glob/minimatch explicitly)

- **tar (high, <=8.0.1, resolved 7.5.24)**: unreachable. tar is pulled only by `pacote`
  (tarball extraction of registry packages), which is pulled only by `@opencode/util`
  (`@opencode/util` deps include `pacote 21.5.1`; audit chain `tar <- pacote <- @npmcli/metavuln-calculator <- ... <- @opencode/util`).
  The provider never imports `@opencode/util`, never calls `pacote`, and has no tar-extraction
  call site. No provider code path invokes `tar.x`/Unpack on any input, trusted or not.
- **glob (moderate, <=14.0.5, resolved 13.0.5)**: unreachable. `glob`'s only dependent in the
  audited tree is `@opencode/util` (direct dep `glob 13.0.5`). Provider src has no glob import;
  no reachable module imports glob.
- **minimatch (moderate, 7.0.0-11.0.7, resolved 10.2.5)**: unreachable. Its parents
  (`@npmcli/arborist`, `@npmcli/map-workspaces`, `@tufjs/models`, `glob`, `ignore-walk`) all sit
  inside the `@opencode/util` subtree, which is never loaded. Provider src has no minimatch
  call site.
- The remaining 13 moderate advisories (`@npmcli/*`, `pacote`, `sigstore`/`tuf*`, `ignore-walk`,
  `npm-packlist`, `@opencode/plugin`, `@opencode/util` themselves): same conclusion - they are
  reachable in the lockfile only through `@opencode/plugin -> @opencode/util`, and that edge is
  never crossed at runtime because the root export of `@opencode/plugin` does not import
  `@opencode/util`.

## Boundary (what this verdict does and does not cover)

- Covered: all of `opencode-vibe-provider/src/**` and the built `dist/**` (complete import
  enumeration including dynamic imports), the exact `exports` entries the provider resolves in
  `@opencode/plugin@2.5.1` and `@opencode/client@2.5.1`, and the root facade package. Within this
  scope the call-site coverage is complete, which is the bar for "confirmed unreachable".
- Not covered (out of scope for this repo's provider dependency surface): the OpenCode host
  process may load `@opencode/plugin/host` -> `@opencode/util` from **its own** `node_modules` when
  running host-side plugin plumbing. That is the host's dependency tree, not the provider
  package's, and not any `opencode-vibe-provider/src` call site. If the threat model is widened
  to "the whole OpenCode process", this must be re-audited against the host's lockfile.
- "Unreachable" here means: no module the provider executes ever imports the flagged packages, so
  their vulnerable functions cannot run with provider-driven input. The packages remain present
  as inert files under `node_modules/` because `@opencode/plugin`'s `package.json` declares
  `@opencode/util` as a dependency.

## DEC-3 recommendation

**DEC-3 not triggered.** No dependency or lockfile change is required for B1. Follow-up stands:
re-run `npm audit --omit=dev` in `opencode-vibe-provider/` whenever `@opencode/plugin` updates
(the caret range `^2.0.0` will pull new copies), and record this verdict in `SECURITY.md` (T05).
Do not run `npm audit fix` / `--force`.
