# Independent audit: opencode-acp-client

Reviewed commit `2c370f6` (main, 2026-12-15). Audit date 2026-12-16. Static review plus clean-environment runs on Linux only.

## Scope and what I actually did

**Repositories.** I cloned the GitHub mirror fresh: HEAD `2c370f6`, 103 commits, one branch (`main`), two annotated tags (`v0.1.0` → `c3f1f37`, `v0.1.1` → `d1d8fee`). GitLab's project page shows the same counts (103 commits, 1 branch, 2 tags), and your GitLab Windows job log checked out `2c370f60` on `main`. I could not open GitLab's commit or tag pages from my environment, so I did **not** directly verify GitLab's tag names or targets. Treat mirror sync as consistent but not fully proven. I did not review your uncommitted local changes.

**Executed by me** (Ubuntu sandbox, fresh clone, nothing modified, no credentials, no Mistral calls):

- Root, Node 20.20.2 and again on Node 22.24.0: `npm ci`, `build`, `typecheck`, `lint`, `audit:mandate`, `unit` (259/259), `integration` (49/49), and `--check` against the fake agent (`result: ok`).
- Provider, Node 22.24.0: `npm ci --install-links=true`, `build`, `typecheck`, `npm test` (234 passed, **13 skipped**; the skips are the three real-server suites).
- `npm pack` of both packages, `scripts/smoke-packed.mjs` (PASS), provider install with npm 9.2.0 (works), `npm audit --omit=dev` on both.

**Not executed by me:** Windows, macOS, WSL, a real OpenCode host, a real `vibe-acp`. The Windows CI results quoted below come from the logs you shared, not from my runs.

## A. Executive assessment

This is a carefully engineered project with unusually disciplined testing: about 21,800 lines of tests against about 18,900 lines of source, a deterministic fake ACP agent, lint rules that enforce the security mandate, and a documented security model that admits its limits (Vibe's own tools are not sandboxed). Everything I could run passed cleanly on both Node 20 and 22. I found **no verified security or data-integrity defects**.

The weaknesses are about how the project is presented and operated, not how it computes:

- **The main product is the hardest part to install and the least tested end to end.** The OpenCode provider needs a flag-dependent install, a hand-edited JSON file with an absolute path, and a platform-specific symlink workaround. No CI job loads the plugin into a real OpenCode.
- **The README leads with the minor component** (the diagnostic CLI) and repeats install steps with different command sets.
- **41% of tracked bytes are finished planning and review documents** (1.27 MB of 3.10 MB), and about 40 references into them need care before they can be moved.
- **Two Node floors (20 and 22.19) complicate docs and CI** for little benefit now that Node 20 is past end of life.

Verdict: suitable for a public *source-only* release after the must-fix list in section I. It is not yet polished for a stranger arriving cold.

## B. Critical / blocking findings

None verified. One risk to record:

**B1. Provider production dependencies carry 16 npm advisories** — *Risk, Medium, P2, effort small.*

- *Where:* `opencode-vibe-provider/package-lock.json`.
- *Evidence:* `npm audit --omit=dev` reports 16 (15 moderate, 1 high). All trace to `@opencode/plugin` → `@opencode/util` → `@npmcli/arborist` / `@npmcli/config` → `tar` (high), `glob`, `minimatch`. The root package reports 0.
- *Impact:* unclear. These are npm-internals libraries pulled in by the host SDK. A plugin that does not extract tarballs probably does not reach the vulnerable paths, but I did not prove that. You cannot fix them directly.
- *Recommendation:* check whether the plugin ever calls into those paths, record the conclusion in `SECURITY.md`, and re-run the audit when `@opencode/plugin` updates. Do not run `npm audit fix --force`.

## C. High-value improvements

**C1. No automated test loads the plugin into a real OpenCode host** — *Verified gap, High, P1, effort medium.*

- *Where:* `opencode-vibe-provider/tests/integration/loading.test.ts`, `form-visibility.test.ts`, `elicitation-e2e.test.ts`; CI header comments in `.gitlab-ci.yml` and `.github/workflows/ci.yml`.
- *Evidence:* these 13 tests skip unless `OPENCODE_TEST_BIN` is set, and CI never sets it. The CI comment says a pinned OpenCode job was considered and rejected (274 MB binary, pty needs).
- *Impact:* the provider is the product, and `@opencode/plugin` is a caret range (`^2.0.0`). Host-API drift would reach users before any test notices.
- *Recommendation:* a scheduled or manual-only job (weekly plus `web` trigger) running just those three suites against a pinned OpenCode, kept out of the per-push pipeline so its size does not slow normal work. At minimum, state in the README which OpenCode version the plugin was last verified against.

**C2. A plain `npm ci` in the provider silently creates the broken symlink** — *Verified, High, P1, effort small.*

- *Where:* `opencode-vibe-provider/package.json` (`"opencode-acp-client": "file:.."`), the committed lock entry (`"link": true`), and four copies of the `--install-links=true` instruction.
- *Evidence:* in my clean clone, `npm ci` (npm 10.9.9) produced a **symlink**; with `install-links=true` in a provider-level `.npmrc` the same command produced a real directory copy. Your README itself says the symlink fails under Windows/WSL.
- *Impact:* anyone who runs `cd opencode-vibe-provider && npm ci` (the obvious thing) gets the failure mode the documentation warns about.
- *Recommendation:* commit `opencode-vibe-provider/.npmrc` containing `install-links=true`. Then regenerate the lock once with it in place so the lock and the install mode agree (I verified `npm ci`; expect a one-time lock diff). The flag can then be removed from `setup`, both READMEs and both CI files.

**C3. Two Node floors and the CI machinery they force** — *Verified, Medium, P2, effort small.*

- *Where:* root `package.json` (`>=20`), provider `package.json` (`>=22.19.0`), README "Requirements", `.gitlab-ci.yml` (Node 22 download block, `apt-get install curl`, roughly 45 lines), both CI files (`setup-node` twice per job).
- *Evidence:* root CI runs on Node 20 only, yet I ran the full root suites on Node 22 and all 308 tests pass. Node 20 reached end of life in April 2026.
- *Recommendation:* raise the root floor to `>=22.19.0` so there is one floor. That deletes the two-version explanation from the docs, the runtime Node download in GitLab CI (use `image: node:22-bookworm-slim`), and the root-on-20 / provider-on-22 split. Trade-off: CLI-only users on Node 20 lose support. For a private, source-only repo that cost is small, but it is your call. The alternative is adding Node 22 to root CI so the existing `>=20` claim stays tested on both.

**C4. Release hygiene: the `v0.1.1` tag has a stale provider lock** — *Verified, Medium, P2, effort small.*

- *Where:* tag `v0.1.1` (commit `d1d8fee`).
- *Evidence:* at that tag the provider lock records `opencode-acp-client` as `0.1.0` while the root is `0.1.1`, so `npm ci` fails there (reproduced earlier from the CI log). Nothing prevents recurrence.
- *Recommendation:* do not move the tag; release `v0.2.0` from a clean state. Add a small release check (script or CI step on `v*` tags) asserting root version, provider version and the lock's `..` entry version agree.

**C5. GitLab's Windows job takes about 17 minutes against about 2 on GitHub** — *Verified from logs, Low-Medium, P3, effort small.*

- *Evidence (your logs):* VM creation 3m22s, cache restore 1m16s, cache save 1m16s, two `npm ci` runs 6m13s (GitHub: 21s), tests 2–4× slower. My Node-unzip theory was wrong; the cached portable Node was found.
- *Recommendation:* try `cache: []` on `verify-windows`, or run that job manually on branches and automatically on tags, since the GitHub mirror already gives a Windows signal in about 2 minutes. Remove the `=== timing` echo lines when done.

## D. Quick wins

- **D1. `.gitignore` gaps** — *Verified, small.* CI creates `.node20/` and `.node22/` inside the project directory (`.gitlab-ci.yml`), and neither is ignored. Also add `.vscode/`, `.idea/`, `Thumbs.db`. `.gitignore` only affects *untracked* files: nothing in this repo is tracked that it should have excluded.
- **D2. `clean` scripts are not Windows-portable** — *Risk (not executed on Windows), small.* `package.json:35` and `opencode-vibe-provider/package.json:22` use `rm -rf dist`, which fails under `cmd.exe`. Replace with `node -e "import('node:fs').then(f=>f.rmSync('dist',{recursive:true,force:true}))"`.
- **D3. README overstates macOS** — *Verified wording issue, small.* The README says macOS is "unit-tested only", but no CI job runs macOS. Tests simulate platform values on Linux. Say "not run on macOS; path logic is covered by platform-parameterised unit tests".
- **D4. Config writes lack the Windows retry that the session store has** — *Risk, Low, small.* `opencode-vibe-provider/src/store.ts` retries transient `EPERM/EACCES/EBUSY` on rename (win32 only). `src/config/manager.ts:117` does a bare `rename`. Config saves are rare, so only reuse the helper if you touch that code.
- **D5. Document what runs where.** The README says Node is needed, but the plugin executes inside OpenCode's runtime; only the host-tools bridge needs a Node binary. A two-line clarification would remove confusion. (*Potential — I did not verify OpenCode's runtime.*)

## E. Optional improvements

- **E1. Very large modules** — *Preference.* `opencode-vibe-provider/src/sessions.ts` (2,669 lines) and `src/state/reducer.ts` (1,187). They are well covered by tests; split only along existing seams the next time you modify them, not as a standalone refactor.
- **E2. Dead source maps in tarballs** — *Verified, negligible.* 96 of 197 files in the root tarball are `.map` files pointing at `../../src/*.ts` with no embedded sources, while `src/` is not shipped. The tarballs are never published, so only fix this if you publish later (`sourceMap` / `declarationMap` in `tsconfig.build.json`).
- **E3. Inconsistent pinning** — *Preference.* `@opencode/client` is pinned exactly (`2.5.1`) while `@opencode/plugin` is a caret range. The lock protects you; C1 would detect drift.

## F. Repository cleanup

**Verified clean:** across all 218 tracked files (3.10 MB, `.git` 1.8 MB) there is no `dist/`, `node_modules/`, tarball, log, `.env`, or IDE file. The only credential-looking strings are test canaries (`tests/fake-agent/fake-agent.mjs:53`, `tests/unit/logging.test.ts`). The only personal-looking path is the anonymised `C:\Users\user\...` in `docs/review/live-phase4.json`.

**The real hygiene problem is process documentation:** 1.27 MB of tracked bytes (41%) sit under `docs/`.

| Path | Size | Recommendation |
| --- | --- | --- |
| `docs/plan/**` (22 files: plan YAML, per-phase reviews, `*.jsonl` probes) | 615 KB | Archive. The work is finished. |
| `docs/implementation-roadmap.md` | 108 KB | Archive. |
| `docs/research/pvlpm-comparison.md`, `community-implementations.md` | 103 KB | Archive. |
| `docs/review/**` (7 files incl. `live-phase1-4.json`) | 105 KB | Archive. |
| `docs/debug/20261124-windows-tui.md`, `docs/archive/removed-tui-and-delegate.md` | 35 KB | Archive in one place; both describe removed components. |
| `docs/qa/**` | 71 KB | **Retain.** The README cites it as evidence for the Windows/WSL claims. |
| `docs/architecture.md`, `acp-compatibility.md`, `development.md`, `distribution.md`, `troubleshooting.md`, `vibe-provider.md` |  | **Retain.** |
| `docs/research/vibe-harness.md`, `acp-protocol.md`, `vibe-check-output.md` |  | Retain as reference. |

**How:** move to `docs/history/` (simplest for links) or tag the current commit `archive/process-docs-2026-12` and delete from `main`. Git history keeps everything either way. **Before moving**, update about 40 inbound references: `docs/architecture.md` (15), `tests/live/README.md` (5), `docs/acp-compatibility.md` (5), `SECURITY.md` (4), `README.md` (2), plus comments in `src/vibe/index.ts`, `src/state/store.ts`, `src/cli/check.ts` and three unit tests. Effort: medium, mostly link fixing.

**Not junk:** `tests/fake-agent/`, `LICENSE`/`NOTICE` (root and provider), `AGENTS.md`, `docs/qa/`.

## G. Installation redesign

**Today:** prerequisites, build root, install provider *with a flag*, hand-edit JSON with an absolute path, restart. Install instructions appear three times in `README.md` and again in the provider README, with different command sets.

**Proposed first-time flow** (`npm run doctor` is a proposal; everything else exists today):

```sh
# once: prerequisites
uv tool install mistral-vibe && vibe --setup
node --version                      # must be >= 22.19

git clone https://gitlab.com/vdimitrov_73/opencode-acp-client.git
cd opencode-acp-client
git checkout v0.2.0
npm run setup                       # installs and builds root + provider
npm run doctor                      # PROPOSED
```

`doctor` would be a roughly 80-line `scripts/doctor.mjs` with no new dependencies. It would run the existing `--check`, confirm the provider `dist/` exists, confirm the facade is a **copy, not a symlink**, check the Node version, and **print** the `plugins` JSON with this checkout's absolute path (with a note about Windows versus WSL path forms). It never writes your OpenCode config. Then paste the snippet into `opencode.json` and restart OpenCode.

- **Upgrade:** `git pull --ff-only && git checkout <tag> && npm run setup && npm run doctor`, then restart OpenCode.
- **Removal:** delete the `plugins` entry, delete the checkout.
- **Recovery:** remove `node_modules` and `dist` in both packages (`npm run clean` once D2 is fixed), then `npm run setup`.

**Why not an installer script:** it would have to edit the user's OpenCode config, which contradicts the repository's stated stance ("no task writes your OpenCode config") and adds three-platform maintenance. A read-only doctor delivers most of the benefit with none of that risk.

## H. README redesign

**Problems (verified in `README.md`, 336 lines):**

1. It leads with the diagnostic CLI; the provider, which is the product, appears mid-document.
2. Install steps appear three times with different command sets, and "Quick start" omits the provider entirely.
3. Internal tracker IDs (`F2`, `N11`) and removal history ("removed on 2026-12-12") appear in user-facing text.
4. The status paragraph mixes verified and unverified claims.
5. Reference material (how it works, layout, test commands, log locations) is mixed with the tutorial.

**Proposed structure:**

1. What it is (three sentences, plus what it is not)
2. Requirements (one table)
3. Install the OpenCode provider (one path, five steps)
4. Verify (`--check` and expected output)
5. Configure (short, link to the options table)
6. Troubleshooting (top five problems, link to the full guide)
7. Platform support (honest matrix)
8. Security and limitations (short, link to `SECURITY.md`)
9. CLI reference
10. Contributing, license

Move "How it works", "Repository layout", "Testing" and "Logs and configuration" into `docs/`.

**Sample introduction:**

> opencode-acp-client lets OpenCode use Mistral Vibe models through the official `vibe-acp` harness. It contains two packages: `opencode-vibe-provider/`, an OpenCode v2 plugin that makes every Vibe model selectable as `vibe-agent/<model>`, and a small shared ACP client with a diagnostic CLI. It does not call the Mistral API or read Vibe credentials; the official Vibe CLI handles authentication.

**Sample platform table** (the manual-QA row repeats your README's claim, which I could not verify):

| Platform | What has been run |
| --- | --- |
| Ubuntu (CI) | Full root and provider suites |
| Windows (CI) | Root process tests, provider unit tests |
| Windows native and WSL (manual) | Live provider turns, December 2026 (`docs/qa/final-qa-report.md`) |
| macOS | Not run; path logic covered by platform-parameterised unit tests |

## I. Release assessment: v0.2.0

**Fix before release:** C2 (`.npmrc`), the C3 decision on the Node floor, C4 (clean release plus a version-consistency gate), the README consolidation in H (including a provider quick start), D3 (macOS wording), and a recorded conclusion for B1.

**Can wait:** C1 (real-OpenCode job; strongly recommended soon, but it needs a pinned binary), F (cleanup; low risk, can ship in the same release), C5, D1, D2, D4, E.

**Verdict:** ready for a public source release once the first list is done. No blocking security or data-integrity defects found. Caveat: Windows, macOS, WSL and a real OpenCode host were not verified by me.

## Prioritized roadmap

**1. Must fix before public release:** C2, C3 decision, C4, H, D3, B1 note.

**2. Strongly recommended for the next version:** C1 (real-OpenCode job), F (archive process docs and fix links), `npm run doctor` (G), D1, D2, C5.

**3. Longer-term:** D4, split `sessions.ts` along natural seams when next touched (E1), consider source-map cleanup only if you ever publish (E2), revisit pinning policy (E3).

**4. Deliberately leave alone:**

- The fake-agent-first test strategy.
- The two-package layout without npm workspaces (intentional, and justified by the `private` paired-checkout model).
- The lint and `audit:mandate` security enforcement.
- The session store's lock and Windows retry design.
- The `file:..` plus `install-links` copy approach (verified to work; just make it the default via `.npmrc`).
- GitLab primary with GitHub mirror, and the decision not to publish to npm (the name collision is documented in `docs/distribution.md`).
- Keeping the GitHub Windows job as your fast Windows signal.
