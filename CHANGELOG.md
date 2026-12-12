# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-12

### Fixed

- Long streaming turns were cut by the fixed 120 s request timeout even
  while `vibe-acp` was actively emitting updates (F12). `session/prompt`
  now runs under a configurable inactivity window (`promptIdleTimeoutMs`,
  default 300 s) that resets on that session's updates and reverse
  requests; ordinary control requests keep the fixed timeout. On expiry
  the client sends `session/cancel`, closes the turn, and rejects with
  `PromptIdleTimeoutError`; late responses are ignored. See
  `docs/qa/final-qa-report.md` (F12) and `docs/troubleshooting.md`.

## [0.1.0] - 2026-12-12

First public release.

### Added

- Shared, headless ACP v1 facade (`src/vibe/`, exported as
  `opencode-acp-client/vibe`): process discovery/spawn with a bounded
  shutdown ladder, session lifecycle, permission queue, file-only redacted
  logging, and a pure state reducer. No agent loop, no tool implementations,
  no direct Mistral API calls, no credential access.
- Diagnostic CLI (`opencode-acp-client --check`): discovers `vibe-acp`,
  completes the ACP `initialize` handshake, prints protocol/agent/capability
  info, and shuts down. Never sends a prompt and never authenticates.
- OpenCode provider plugin (`opencode-vibe-provider/`, provider id
  `vibe-agent`, OpenCode v2 plugin API): every model `vibe-acp` advertises
  becomes a selectable OpenCode model with thinking levels as variants;
  persistent per-OpenCode-session Vibe sessions with incremental delivery,
  host compaction mirroring (`/compact`), idle retirement and resume,
  reasoning/tool/plan streaming, usage and spend tracking, a catalogue
  cache, a permission bridge through OpenCode's prompt, and elicitation via
  host forms.
- Optional host-tools bridge (R15): exposes selected OpenCode tools to Vibe
  over a local IPC socket (Unix socket / Windows named pipe under the temp
  directory, no TCP). Disabled by default; individual tools are enabled
  only via the file-only `vibe-agent.json` setting.
- Fake-agent-first test discipline: deterministic ACP peer under
  `tests/fake-agent/`, root unit/integration suites, and provider suites
  including real-server loading. No test sends a live model prompt.
- Security enforcement: ESLint mandate rules and `npm run audit:mandate`
  (dependency allowlist, no Mistral SDK/API hosts, no credential stores, no
  shell-string execution, no network servers outside the bridge files).

### Verified

- `--check` against `vibe-acp` 3.2.x on Linux/WSL (non-billable handshake).
- Live provider turns on Windows and WSL in December 2026; evidence in
  `docs/qa/` (historical record).
- Linux/WSL is the verified platform. Windows provider operation was
  live-verified, but native Windows paths remain best-effort; macOS paths
  are unit-tested only. See `docs/troubleshooting.md`.

### Known limitations

- ACP protocol v1 only.
- Vibe's own builtin tools are not sandboxed by this client or the provider
  (finding F2 in `SECURITY.md`); approvals go through Vibe's permission
  system surfaced in OpenCode. Never treat a provider session as sandboxed.
- No code signing, reproducible-build attestation, or update channel yet.
- No independent security audit has been performed.
