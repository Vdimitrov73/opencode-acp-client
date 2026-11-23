# TUI stack research for the standalone ACP-client TUI (T04)

- Read/researched on: 2026-11-23 (exploration_mode: deep)
- Scope: pick ONE TUI library + component structure for the screen spec, and
  decide Node vs Bun, for a standalone TypeScript ACP v1 client on
  Node.js >= 20 (this machine: Node v20.19.2 + npm 9.2.0, Bun NOT installed,
  verified via `node --version` / `which bun`; targets win/mac/linux).
  ACP layer stays UI-independent; SDK is ESM-only `@agentclientprotocol/sdk@2.9.1`
  with required peer `zod` (see docs/research/acp-protocol.md).
- All registry/GitHub data below was fetched live on 2026-11-23 from
  registry.npmjs.org and api.github.com.

## 1. What OpenCode's own TUI uses (anomalyco/opencode)

- Repo: github.com/anomalyco/opencode, default branch `dev`, 228,776 stars,
  31,109 forks, 4,017 open issues, `pushed_at` 2026-11-23T18:10:03Z (active).
  Latest GitHub release **v2.4.1 published 2026-11-23T15:57:40Z** (same day;
  ships per-OS CLI zips + desktop installers).
- The TUI is `packages/tui` (`@opencode/tui` v2.4.1, `"type": "module"`) and its
  dependencies are: **`@opentui/core`, `@opentui/keymap`, `@opentui/solid`,
  `solid-js`** (all `catalog:`), plus `diff`, `effect`, `remeda`,
  `strip-ansi`, `fuzzysort`. Source:
  raw.githubusercontent.com/anomalyco/opencode/dev/packages/tui/package.json
- The older v1 line (`@opencode-ai/tui` 1.17.13, commit 4e5469d) is the same
  stack: `@opentui/core` + `@opentui/keymap` + `@opentui/solid` + `solid-js`.
  => Both current release lines use **OpenTUI + Solid**, not Ink.
- `packages/app` in the current repo is the web/desktop app (Vite 8 + solid-js
  + Tailwind 4 + Playwright), NOT the terminal UI. Historically the terminal UI
  was Ink-based (early sst/opencode) and was migrated to OpenTUI (e.g.
  junhoyeo/tokscale commit "Removed ink dependency, added @opentui/solid,
  solid-js").
- Distribution: npm `opencode-ai` (latest 1.19.6) is a thin shim with
  per-platform `optionalDependencies` (`opencode-linux-x64`, `opencode-darwin-arm64`,
  `opencode-windows-x64`, ...musl variants) — i.e. Bun-compiled single binaries.
- Root package.json pins `@opentui/solid: 0.4.5` (catalog), while the opentui
  monorepo itself is at 0.9.8 — OpenCode lags the library.

## 2. OpenTUI itself (anomalyco/opentui, formerly sst/opentui)

- Repo: 13,893 stars, 827 forks, 79 open issues, `pushed_at` 2026-11-23T16:32:06Z,
  MIT, not archived, created 2025-07-21. Release cadence ~near-daily:
  v0.9.8 published 2026-11-23T14:41:17Z, v0.9.7 2026-11-20. Release notes for
  every release since 0.5.0 at opentui.com/docs/releases.
- npm `@opentui/core` latest **0.9.8**: `"type": "module"`, `engines: {"bun":
  ">=1.3.14", "node": ">=26.4.0"}`, exports map with `bun`/`node` conditions.
  **Node 20 is NOT supported.** Node path additionally requires ESM plus
  `--experimental-ffi` (opentui.com/docs/getting-started/runtime-support:
  "Bun 1.3.14 or later, or Node.js 26.4.0 or later with ECMAScript modules and
  --experimental-ffi"; CJS `require()` fails with `ERR_REQUIRE_ASYNC_MODULE`
  because the core root is an async ESM graph). Bun 1.4+ required on Windows
  arm64 (Bun 1.3 has no FFI there).
- Native core: Zig library with C API, shipped as 8 optional platform packages
  (`@opentui/core-{darwin,linux,win32}-{x64,arm64}` + `-musl` for linux),
  selected via `OPENTUI_LIBC` on Linux; plus runtime assets (parser worker,
  tree-sitter WASM) via `OTUI_ASSET_ROOT`. Node acceptance CI only on Linux x64
  for packed/SEA lanes; Node SEA must extract embedded native bytes and set the
  asset root first (opentui.com/docs/reference/standalone-executables).
- Bindings: `@opentui/react` 0.8.4 (2026-11-10, peer React >=19.2, **no Node CI
  lane**), `@opentui/solid` 0.9.8 (peer solid-js ^1.9.12; depends on
  @babel/core + babel-preset-solid; on Node start with
  `node --conditions=browser --experimental-ffi`), `@opentui/keymap`.
- Built-in rich components (opentui.com/docs/components): Text, Box, Input,
  Textarea, Select, TabSelect, Slider, ScrollBox/ScrollBar, **Code, Markdown,
  Diff, LineNumber, TextTable** (Markdown/Code/Diff syntax highlighting via
  tree-sitter, peer `web-tree-sitter@0.25.10`, host-side parsing), ASCIIFont,
  Image/Video/QR, embedded terminal. Native frame renderer (0.8.0 made frames
  cheaper by skipping unchanged cells).
- Docs: opentui.com (Mintlify), versioned (0.9.8 / next), very thorough:
  runtime-support matrix, components, keymap, plugins, ship/deploy, env vars,
  terminal capabilities, releases. Docs quality: high.
- Ink-compat: **no first-party Ink compatibility layer**. The only bridge found
  is community `opentui-island` (benvinegar, npm 0.2.0), which embeds OpenTUI
  "islands" inside Ink/pi-tui hosts by spawning a **Bun sidecar** — confirming
  the two ecosystems are separate and mixing them needs Bun.

## 3. Ink (vadimdemedes/ink) + ecosystem

- Repo: 40,317 stars, 1,070 forks, 31 open issues, `pushed_at`
  2026-11-23T18:06:44Z, MIT, discussions enabled. Release cadence ~monthly:
  v8.0.0 2026-10-03, v7.1.1 2026-07-16, v7.1.0 2026-06-17, v7.0.1..v7.0.6
  2026-04..06. npm dist-tags: `latest: 8.0.0`, `next: 3.0.0-7`.
- Version/Node matrix (npm registry, fetched 2026-11-23):
  - `ink@8.0.0`: `"type":"module"`, `engines: {"node": ">=22"}`, peer
    `react >=19.3.0`. New: incremental rendering skips unchanged line
    prefixes; `contentOffsetX/Y` for scrollable views; `useInput` drops
    unrecognized control sequences; accepts any Node stream as stdio.
  - `ink@7.x`: v7.0.0 breaking "Require Node.js 22", React 19.2; adds
    `useWindowSize`, `usePaste`, `alternateScreen`, `useAnimation`,
    `suspendTerminal()` (v7.1.0); backspace now reported as `key.backspace`.
  - `ink@6.8.0` (and 6.6.0): `"type":"module"`, **`engines: {"node": ">=20"}`**,
    peer `react >=19.0.0`, ESM-only exports. => **Node v20.19.2 works with
    ink ^6.x only**; ink 7/8 require Node >= 22.
- Relevant Ink features for our screen spec: `render()` options
  (`alternateScreen`, `incrementalRendering` — diffed output, avoids flicker),
  `<Static>` (scrollback items written once above the live frame),
  `useInput` (raw-mode keypresses; v7+ has Kitty keyboard protocol),
  `useApp().exit()`, `useStdin`/`useStdout`/`useStderr`, `useFocus`/
  `useFocusManager`, Yoga flexbox layout (`<Box>`), `<Text>`/`<Spacer>`/
  `<Newline>`/`<Transform>`. Resize: Ink listens to SIGWINCH/'resize' and
  re-renders; in v6 use `stdout.on('resize')` + `stdout.columns` manually
  (`useWindowSize` exists only in v7+). No native addons (yoga-layout ships
  as JS/WASM) => trivial win/mac/linux installs.
- Input ecosystem: `ink-text-input@6.0.0` — ESM, `engines node>=18`, peer
  `ink>=5, react>=18` (works with ink 6), but **single-line only**. No
  maintained first-party multiline input; agent CLIs build their own
  multiline editor on `useInput` (community `react-ink-textarea` exists,
  maintenance unclear). We will write a small custom multiline editor.
- Who else uses Ink for agent TUIs on Node: **Gemini CLI**
  (@google/gemini-cli; uses ink via fork `@jrichman/ink@6.4.10`), **Qwen Code**
  (QwenLM/qwen-code: ink 7 + React 19 is the default renderer; OpenTUI is only
  opt-in behind `QWEN_TUI_RENDERER=opentui`, with a parity-defect sweep doc
  comparing against ink). Conversely luongnv89/asm migrated FROM @opentui/core
  TO ink specifically so the tool runs on "Node.js >= 18 alone" without a Bun
  re-exec. ACP ecosystem clients are mostly editors (Zed/Neovim/VS Code/Goose);
  terminal ACP clients in Node are new territory — Ink is the proven Node
  choice, OpenTUI the proven Bun choice.
- Docs: term.ink + long GitHub README (hooks, components, render options,
  examples incl. scroll/static). Docs quality: high.

## 4. Alternatives checked and rejected

- blessed / neo-blessed family: original chjj/blessed stale; `neo-blessed@0.2.0`
  flagged INACTIVE by Snyk; `@blessed/neo-blessed@1.0.0` last published ~6
  years ago; only random forks (`@rook2pawn/neo-blessed@2.0.2`,
  `neo-neo-blessed`) remain. CJS widget model, effectively unmaintained.
  Rejected.
- yocto-* packages (sindresorhus) are utilities (spinners/queue), not TUI
  frameworks. Rejected as a framework.

## 5. Markdown + syntax highlighting inside a TUI (Node 20-compatible)

- `marked@18.2.1`: ESM-only (`"type":"module"`, attw esm-only profile),
  `engines node >= 20`. OK on our runtime.
- `marked-terminal` (marked -> ANSI renderer):
  - v8.0.0 (18 days before research date): `engines node >= 22.12`, ESM,
    peer `marked >=13 <19`, deps include `emphasize@^7` (code highlighting),
    `cli-table3`, `supports-hyperlinks`. NOT installable on Node 20.
  - v7.0.0: `engines node >= 16`, dual ESM/CJS, peer `marked >=1 <13`
    (pair with `marked@^12`), uses `cli-highlight`. Works on Node 20.
  - `ink-markdown@1.0.4` is unmaintained (2023, peer ink>=2/react>=16) — do not use.
- Code-block highlighting to ANSI:
  - `emphasize@7.0.0`: ESM, no engines cap (runs on Node 20), lowlight +
    highlight.js 11 + chalk 5. This is what marked-terminal 8 uses.
  - `shiki@4.6.0`: ESM, `engines node >= 20`, supports ANSI output
    (`codeToAnsi`); heavier (bundled grammars/themes), best quality.
  - `cli-highlight@2.1.11` standalone: stale (2021, highlight.js 10, chalk 4,
    CJS) — avoid as a direct dep.
- Diff previews: `diff` npm package (v9, ESM; also an @opentui/core dep) to
  compute line diffs of ACP `ToolCallContent {type:"diff"}` old/new text,
  then color +/- lines ourselves (trivial).
- Recommended combo (Ink + Node 20): `marked` + `marked-terminal` for prose
  (pin `marked@^12` + `marked-terminal@^7` on Node 20; upgrade to
  `marked@^18` + `marked-terminal@^8` if/when we require Node >= 22.12),
  code blocks via `emphasize` (or `shiki` if bundle size is acceptable) wired
  through `marked-highlight`, diffs via `diff`. Render the resulting ANSI
  string inside Ink `<Text>` (Ink passes ANSI through). If we had chosen
  OpenTUI, Markdown/Code/Diff + tree-sitter come built in — that is OpenTUI's
  main UX advantage.

## 6. Runtime recommendation: Node (not Bun)

- This machine has Node v20.19.2 + npm 9.2.0 and **no Bun** (verified). Target
  is "Node.js >= 20" cross-platform, so the deliverable must run on Node 20.
- `@agentclientprotocol/sdk@2.9.1` is ESM-only with required peer `zod`, no
  `engines` field, relies on global web streams => fine on Node >= 20
  (acp-protocol.md section 2/9).
- Decisive fact: `@opentui/core@0.9.8` engines are `bun >= 1.3.14` or
  `node >= 26.4.0` (+ `--experimental-ffi`) => **OpenTUI cannot run on
  Node 20 at all**. Ink 6 runs on Node >= 20 with zero native deps.
- Packaging options compared:
  - npm `bin` distribution: simplest, cross-platform, zero build magic;
    recommended primary channel.
  - Node SEA (single executable): experimental on Node 20 (Stability 1), the
    embedded main must be **CommonJS** on v20, requires `postject` injection;
    conflicts with our ESM-only dependency chain (SDK, ink, marked) => painful
    on Node 20 (Node 26 core adds `--build-sea`/`node:sea` but we target 20).
  - `vercel/pkg` / `nexe`: unmaintained (pkg archived, last release years ago).
  - `bun build --compile`: produces single binaries but needs Bun at build
    time and embeds the Bun runtime; fine as an *optional* extra channel, not
    a requirement. It is also the only way to ship OpenTUI conveniently
    (OpenTUI's own docs: bun compile embeds the native lib; Node SEA needs
    asset extraction + OTUI_ASSET_ROOT).
- Recommendation: **Node >= 20, ESM ("type": "module", tsconfig NodeNext),
  ink@^6.8.0 + react@^19, distributed as an npm package with a `bin` entry**;
  optionally add `bun build --compile` later for single-file builds. Bun stays
  out of the required toolchain.

## 7. Comparison table: OpenTUI vs Ink (as of 2026-11-23)

| Criterion | OpenTUI (@opentui/core 0.9.8) | Ink (6.8.0 / 8.0.0) |
| --- | --- | --- |
| Maintenance | Very active: v0.9.8 released 2026-11-23 (same day), v0.9.7 on 11-20; 13.9k stars, 79 open issues | Very active: v8.0.0 2026-10-03, monthly v7.x; 40.3k stars, 31 open issues |
| Docs quality | Excellent, versioned Mintlify site (opentui.com), releases/notes since 0.5.0 | Excellent README + term.ink, examples |
| Node 20 support | NO (engines: bun>=1.3.14 or node>=26.4.0 + --experimental-ffi; CJS require fails) | YES for ink ^6.x (engines node>=20); ink 7/8 need node>=22 |
| ESM/CJS | ESM only, async ESM graph | ESM only ("type":"module") since v4+ |
| Native deps | 8 platform native packages (Zig core) + tree-sitter WASM assets; musl detection; SEA asset extraction | none (yoga-layout is JS/WASM) |
| Markdown/code/diff | Built in (Markdown, Code, Diff renderables, tree-sitter) | Not built in; compose marked/marked-terminal + emphasize/shiki + diff |
| Ink-compat layer | None first-party; community opentui-island needs a Bun sidecar inside Ink | n/a (is Ink) |
| Input model | Renderables + keymap (@opentui/keymap), textarea/input components | React hooks: useInput (raw mode, kitty protocol in v7+), useFocus; single-line ink-text-input; custom multiline |
| Streaming/scrollback | Native frame diffing (0.8.0 cheaper frames), ScrollBox sticky follow | <Static> for scrollback + incrementalRendering; v8 skips unchanged line prefixes |
| Resize | Native renderer handles resize (incl. after suspend) | SIGWINCH/'resize' -> re-render; useWindowSize in v7+ only (v6: manual) |
| Proven agent TUI | OpenCode v1.17.13 and v2.4.1 (packages/tui, @opentui/solid) | Gemini CLI, Qwen Code (default ink renderer) |
| Bindings | Solid (@opentui/solid 0.9.8) or React (@opentui/react 0.8.4, react>=19.2, no Node CI) | React (peer react>=19 for v6) |
| Single-file packaging | bun compile embeds native lib; Node SEA needs asset extraction | bun compile easy; Node SEA CJS-only main on Node 20 |

## 8. RECOMMENDATION

**Single recommended TUI lib: Ink, pinned `ink@^6.8.0` + `react@^19` (Node >= 20
compatible; if we ever drop Node 20, move to ink 8).** Markdown via
marked + marked-terminal (v7 pairing on Node 20), code via emphasize (or
shiki), diffs via `diff`. Runtime: **Node >= 20 ESM, npm bin distribution**;
Bun only as an optional compile channel. OpenTUI is the better *product* UX
(built-in Markdown/Code/Diff, native renderer) but is hard-blocked by its
runtime floor (Bun or Node >= 26.4 + experimental FFI) against our Node >= 20
mandate and this machine.

Component structure mapping to the screen spec (Ink/React, ACP layer untouched):

```
<App>  render(<App/>, { incrementalRendering: true })   // no alternateScreen: keep terminal scrollback
  <Box flexDirection="column" height={rows}>
    <Header/>            // 1 row: app name | "Vibe" agent indicator | connection dot+label | project dir | session status
    <Conversation flexGrow={1} overflow="hidden" flexDirection="column">
      <Static items={finalizedMessages}>   // scrollback, rendered once -> no re-render cost
        <Message/>        // user/agent/thought blocks: markdown via marked-terminal ANSI in <Text>,
                          // code blocks via emphasize/shiki, reasoning dim/italic, errors red
      </Static>
      <LiveTurn/>          // streaming tail (below Static): agent_message_chunk appended to state,
                           // throttled ~30-60fps; tool calls as <ToolCall> rows keyed by toolCallId,
                           // expandable (collapsed/expanded state + key toggle), progress spinner for
                           // in_progress, diff preview rendered from ToolCallContent diff via `diff`
      <PermissionPrompt/>  // rendered inline as last child when session/request_permission pending;
                           // resolves the SDK handler promise on selection; multiple requests queued;
                           // input routed to it while visible so the UI stays responsive
    </Conversation>
    <InputBox borderStyle="round">         // custom multiline editor on useInput: Enter=newline,
      <MultilineEditor/>                   // Ctrl+Enter (or Ctrl+S) = send, Esc = cancel turn,
                                           // Ctrl+C = clear/quit, Up/Down = history
    </InputBox>
    <StatusBar/>           // 1 row: activity spinner (cli-spinners), connection, cwd, shortcut hints
  </Box>
```

State flow: ACP SDK (UI-independent) -> session store (append chunk by messageId,
upsert tool_call by toolCallId) -> React state -> components above. Permission
handler returns a promise resolved by `<PermissionPrompt/>`; the SDK dispatches
handlers concurrently (acp-protocol.md), so the UI never blocks on it.

## 9. Compatibility problems / risks

1. **OpenTUI vs Node 20**: engines `node>=26.4.0` or `bun>=1.3.14` — hard
   blocker on this machine; would force Bun install or Node 26. (Decisive.)
2. **Ink major drift**: ink 7/8 require Node >= 22; on Node 20 pin `ink@^6.8.0`.
   v6 lacks `useWindowSize`/`usePaste`/`suspendTerminal` — use
   `stdout.on('resize')` + `stdout.columns` for resize, and handle paste as
   plain input. v7 changed Backspace to `key.backspace` (v6 reports
   `key.delete` for 0x7F on most terminals) — handle both keys.
3. **Raw mode on Windows**: `stdin.setRawMode` works in Windows Terminal,
   conhost, PowerShell (libuv), but stdin is a pipe under mintty/Git Bash and
   some WSL setups — raw mode throws (ink issue #166 "setRawMode fails when
   running with non-TTY stdin"; mintty needs winpty). Guard: if
   `!process.stdin.isTTY`, degrade to non-interactive plain-log mode instead of
   crashing; document Windows Terminal as the supported shell.
4. **Resize events**: POSIX uses SIGWINCH, Windows emits 'resize' on stdout;
   Ink subscribes to both and re-renders, but custom components must not cache
   widths/heights — read them per render (stdout.columns / measured box).
5. **Streaming re-render cost**: Ink re-renders the whole tree on each state
   change. Mitigations: `<Static>` for all finalized scrollback, `incrementalRendering: true`,
   throttle chunk updates to ~30-60 fps, `React.memo` on message components,
   cache parsed markdown per message and only re-parse the streaming tail.
6. **ESM-only chain**: SDK 2.9.1, ink 6+, marked 18 are all ESM-only; package
   must be `"type": "module"` with tsconfig `NodeNext`; `zod` peer must be
   installed explicitly. No `require()` anywhere.
7. **Untrusted agent output**: ACP security rules require neutralizing terminal
   escape sequences and sanitizing markdown from the agent before rendering
   (acp-protocol.md section 9); ink v8 strips control chars in `<Text>` but we
   sanitize ourselves on Node 20 / ink 6.
8. **Wide chars / CJK / emoji**: wrapping is Yoga + string-width; historical
   ink bugs with CJK truncation/overlap were fixed over v6-v8 — test with
   wide chars, and keep `wrap` modes explicit.
9. **Scrollback vs alternate screen**: do not use `alternateScreen` if we want
   the terminal's own scrollback to keep history; `<Static>` output stays in
   scrollback (ink v8 fixed several scrollback/clear regressions; on v6 verify
   behavior in tests).
10. **Concurrent permission requests**: SDK handlers run concurrently; queue
    `session/request_permission` prompts in the UI and MUST answer `cancelled`
    for all pending ones on `session/cancel` (spec + acp-protocol.md).
11. **Non-TTY / CI**: render must be skipped or replaced by line logging when
    stdout is not a TTY (also `is-in-ci`); keep ACP logic testable headless.
12. **Single-file builds on Node 20**: Node SEA is experimental and CJS-main
    only on v20 — conflicts with ESM-only deps; prefer npm bin, or optional
    `bun build --compile`. OpenTUI would additionally need native-asset
    extraction + `OTUI_ASSET_ROOT` under SEA.

## 10. Sources (all fetched 2026-11-23)

- github.com/anomalyco/opencode — repo API (stars 228776, pushed_at 2026-11-23T18:10:03Z), releases API (v2.4.1 @ 2026-11-23T15:57:40Z)
  - raw .../dev/packages/tui/package.json (`@opencode/tui` v2.4.1: @opentui/core, @opentui/keymap, @opentui/solid, solid-js)
  - raw .../dev/packages/app/package.json (`@opencode/app` v2.4.1: Vite + solid-js web/desktop app, not the TUI)
  - raw .../4e5469d.../packages/tui/package.json (`@opencode-ai/tui` 1.17.13: same OpenTUI stack)
- registry.npmjs.org/opencode-ai/latest — 1.19.6, per-platform optionalDependencies binaries
- github.com/anomalyco/opentui — repo API (13893 stars, 79 issues, pushed 2026-11-23T16:32:06Z), releases API (v0.9.8 2026-11-23T14:41:17Z, v0.9.7 2026-11-20, near-daily cadence)
- registry.npmjs.org/@opentui/core/latest — 0.9.8, engines {bun>=1.3.14, node>=26.4.0}, 8 platform optionalDeps, peer web-tree-sitter 0.25.10, type module
- registry.npmjs.org/@opentui/solid/latest — 0.9.8, peer solid-js ^1.9.12, @babel/core + babel-preset-solid
- registry.npmjs.org/@opentui/react/latest — 0.8.4 (2026-11-10)
- opentui.com/docs/getting-started/runtime-support — Node 26.4+ ESM + --experimental-ffi; ERR_REQUIRE_ASYNC_MODULE; native artifacts table; OPENTUI_LIBC / OTUI_ASSET_ROOT; SEA asset extraction; win arm64 needs Bun 1.4
- opentui.com/docs/releases, /docs/components (Markdown, Code, Diff, Textarea, Input, ScrollBox), /docs/reference/tree-sitter, /docs/reference/standalone-executables
- github.com/vadimdemedes/ink — repo API (40317 stars, 31 issues, pushed 2026-11-23T18:06:44Z), releases API (v8.0.0 2026-10-03; v7.1.1 2026-07-16; v7.1.0 2026-06-17; v7.0.x 2026-04..06), release notes (v7.0.0 "Require Node.js 22"; v8.0.0 incremental line-prefix skipping, stream stdio, control-sequence dropping)
- registry.npmjs.org/ink/latest — 8.0.0, engines node>=22, peer react>=19.3.0, type module; /ink/6.8.0 and /ink/6.6.0 — engines node>=20, peer react>=19.0.0, type module; /-/package/ink/dist-tags — latest 8.0.0, next 3.0.0-7
- registry.npmjs.org/ink-text-input/latest — 6.0.0, ESM, engines node>=18, peer ink>=5 react>=18 (single-line only)
- registry.npmjs.org/marked/latest — 18.2.1, engines node>=20, ESM-only
- registry.npmjs.org/marked-terminal/latest — 8.0.0, engines node>=22.12, peer marked >=13 <19, deps emphasize/cli-table3; /marked-terminal/7.0.0 — engines node>=16, dual ESM/CJS, peer marked <13; dist-tags latest 8.0.0
- registry.npmjs.org/emphasize/latest — 7.0.0, ESM, no engines cap, lowlight/highlight.js 11 + chalk 5
- registry.npmjs.org/shiki/latest — 4.6.0, engines node>=20, ESM
- registry.npmjs.org/cli-highlight/latest — 2.1.11 (2021, stale, CJS); registry.npmjs.org/ink-markdown/latest — 1.0.4 (2023, stale)
- neo-blessed ecosystem: npmjs.com/package/@blessed/neo-blessed (1.0.0, ~6 years old), Snyk neo-blessed INACTIVE, @rook2pawn/neo-blessed 2.0.2 fork
- Agent-CLI evidence: agent-safehouse.dev (Gemini CLI uses ink fork @jrichman/ink@6.4.10); QwenLM/qwen-code commits/docs (ink 7 + React 19 default, OpenTUI opt-in via QWEN_TUI_RENDERER=opentui, 2026-09-10 parity defect sweep doc); luongnv89/asm PR #226 (migrated @opentui/core -> ink to run on Node-only, no Bun re-exec); junhoyeo/tokscale PR #2 (removed ink, added @opentui/solid)
- benvinegar/opentui-island (npm 0.2.0) — OpenTUI islands inside Ink via Bun sidecar (no first-party ink-compat in OpenTUI)
- Windows raw mode: github.com/vadimdemedes/ink issue #166 (setRawMode with non-TTY stdin); microsoft/inshellisense issue #58 (mintty/Git Bash needs winpty/raw-mode enable)
- Node SEA: nodejs.org docs v20 (Stability 1 experimental, CJS main, .exe on Windows) and v26 (--build-sea, node:sea); vercel/pkg unmaintained
- agentclientprotocol.com/get-started/clients + libraries/typescript — ACP clients are mostly editors (Zed, Neovim, VS Code, Goose); TS SDK 2.9.1
- Local machine: `node --version` -> v20.19.2, `npm --version` -> 9.2.0, `which bun` -> not installed
- docs/research/acp-protocol.md (T02) — SDK 2.9.1 ESM-only, zod peer, client() API, concurrency and security notes used in sections 6/8/9
