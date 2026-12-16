# Distribution model and package readiness

## Decision

The supported distribution model is **installation from this Git repository**
(a clone or a tagged source checkout). Neither package is published to npm:

- the root `opencode-acp-client` package is marked `"private": true`;
- `opencode-vibe-provider` remains `"private": true` and depends on the root
  facade through `file:..`.

Do not run `npm install opencode-acp-client`: that npm name belongs to an
unrelated project. See [README.md](../README.md) for the source-checkout
install steps.

This document records the packaging evidence, compares the source-only model
with independent npm publication, and lists the changes that would be required
if that decision is revisited. Independent npm publication is not implemented
here.

## Components and installation boundary

| Component | Location | Consumer | Distribution form |
|---|---|---|---|
| Diagnostic CLI | `src/cli/` | `node dist/cli/main.js --check`, or the `opencode-acp-client` bin after `npm run build` | Root package, source checkout; `--check` handshake only |
| Shared facade | `src/vibe/` | Imported as `opencode-acp-client/vibe` by the provider | Root package; consumed from the checkout through `file:..` |
| OpenCode provider | `opencode-vibe-provider/` | OpenCode v2, registered by absolute checkout path | Private package; paired with the root checkout, not independently installable from its tarball |

The provider's `npm ci` copies the built root facade into
`opencode-vibe-provider/node_modules/opencode-acp-client` because the
committed `opencode-vibe-provider/.npmrc` sets `install-links=true`. The copy,
not a symlink, is the supported cross-platform result and includes the root
`dist/` directory.

## Package identity and registry checks

Checked on 2026-12-15 with `npm view`:

| Name | Registry result |
|---|---|
| `opencode-acp-client` | Taken by an unrelated Apache-2.0 project: version `0.4.0-rc.0`, repository `github.com/pi-is314/opencode-acp-client`, maintainer `yue_sj <ysrj@me.com>` |
| `opencode-vibe-provider` | Not found (HTTP 404) |
| `@vdimitrov73/opencode-acp-client` | Not found (HTTP 404) |
| `@vdimitrov73/opencode-vibe-provider` | Not found (HTTP 404) |
| `@vdimitrov_73/opencode-acp-client` | Not found (HTTP 404) |
| `@vdimitrov_73/opencode-vibe-provider` | Not found (HTTP 404) |

A 404 means the name was not registered at that moment; it does not mean the
scope is owned by this project or reserved. Publishing under a scope requires
npm account or organization ownership of that scope, and availability can
change. No rename, import change, or scope assumption is made here.

## `private: true` on the root package

The root package is marked `"private": true` because the repository is source
only and the unscoped npm name is owned by another project. This prevents
accidental publication while preserving local installation paths.

Tested in disposable copies before and after adding `"private": true`:

| Operation | Without `private` | With `private: true` |
|---|---|---|
| `npm ci` | exit 0 | exit 0 |
| `npm run build` | exit 0 | exit 0 |
| `npm link` (temporary prefix) | exit 0, global bin works | exit 0, global bin works |
| `npm install -g .` (temporary prefix) | exit 0, global bin works | exit 0, global bin works |
| installed bin `--check --vibe-acp <fake-agent>` | `result: ok` | `result: ok` |
| `npm pack` and install of the root tarball | not changed | exit 0, installed CLI `result: ok` |
| provider `npm ci` with root build | not changed | exit 0, copy with `dist/`, facade imports |

No actual `npm publish` was run. npm 9.2.0 `npm publish --dry-run` still
rendered a tarball even for a private package; real publication is the
operation the `private` flag is intended to block. The release process below
never publishes.

## Source-only vs independent npm publication

| Aspect | Source-only Git checkout (current) | Independently published root and provider |
|---|---|---|
| Install command | `git clone`, then `npm run setup` | `npm install -g <root-name>` and provider configured with `<provider-name>` |
| Package identity | Local names; root npm name is taken; both private | Must decide and own available names, likely a scope |
| Provider dependency | `opencode-acp-client: "file:.."` copy | Provider depends on the published root package by semver |
| Lockfiles | Two committed lockfiles, one per package | Still two lockfiles; add coordinated publish/version compatibility |
| Artifacts | Git tags and source archives; internal tarballs for smoke only | Registry tarballs, checksums, provenance, and release notes |
| Versioning | One repository tag covers both packages | Decide independent versions or release both together |
| Release automation | Tag triggers existing verification; no secrets | Tag-only publish order (root before provider), registry auth, provenance, rollback |
| Node requirements | Root and provider both declare `>=22.19.0` (one floor) | Same floor must be clear per published package |
| OpenCode configuration | Provider registered by absolute checkout path | Verify OpenCode plugin resolution of a registry package spec, or keep a path install |
| Smoke test | Internal paired packed smoke (`scripts/smoke-packed.mjs`) | Add a clean-directory install test of each raw published tarball |

### Changes required for source-only (maintained now)

1. README and provider README state that installation is from Git only and warn
   against `npm install opencode-acp-client`.
2. Both manifests stay private; provider keeps `file:..`.
3. Provider tarball ships `LICENSE` and `NOTICE`; root tarball ships `LICENSE`
   and `NOTICE`.
4. `scripts/smoke-packed.mjs` tests the paired layout with `file:..` intact
   and is explicitly not a registry-installation test.
5. Release is a tag plus green verification; no publish or release secrets.

### Required changes and decisions for independent npm publication

Do not implement these without an explicit distribution decision. The complete
migration would require:

1. **Choose identities and verify ownership.** Select a scope the project
   actually owns (for example an organization scope), confirm the exact root
   and provider names, and update package names, provider imports/dependency,
   lockfiles, bin metadata, README, and tests. Do not rename to an unverified
   scope even if `npm view` returns 404.
2. **Publish the root first.** Remove `"private": true` from the root manifest,
   add npm metadata (`repository`, `homepage`, `bugs`, `keywords`, `author`),
   review the bin name collision with the unrelated package, and publish the
   facade/CLI version.
3. **Publish the provider second.** Remove `"private": true` from the provider,
   replace `opencode-acp-client: "file:.."` with a compatible semver range
   against the published root package, regenerate only the justified lockfile
   entries, add provider npm metadata, and publish after the root is available.
4. **Verify consumer installation.** Keep the existing paired checkout support,
   add an independent raw-tarball install test (no dependency rewrite) for both
   packages, and verify how OpenCode resolves the provider from the registry
   (or document a required absolute path).
5. **Decide versioning and compatibility policy.** Either version both packages
   together or define the provider's supported root semver range and release
   order.
6. **Add a publishing pipeline only with credentials and governance.** Decide
   the single publisher (GitLab or GitHub), add protected release secrets,
   provenance/attestations, tag-scoped publish jobs, pack audits, and rollback
   steps. Do not publish both packages independently without coordination.
7. **Decide npm distribution policies.** Confirm Node support, license/NOTICE
   packaging, deprecation/redirect behavior for the old root name, and
   maintainership of the scope.

Required decisions before any publication: package names/scope ownership,
registry publisher and credentials, versioning strategy, OpenCode plugin
resolution model, and whether the security review required for public package
distribution is complete.

## Packed smoke test boundary

`scripts/smoke-packed.mjs` is an **internal packed-package smoke test**, not a
test of independent registry installation. It packs both packages, installs
the root tarball and runs `--check` against the fake agent, checks tarball
contents (`LICENSE` and `NOTICE`), and verifies the provider tarball only in the
supported paired layout with its original `file:..` dependency and
`"private": true` intact. The paired step uses the committed provider lockfile
and `.npmrc` and runs a plain `npm ci`.

The raw provider tarball is not independently installable. It is not offered
for `npm install` and the smoke test does not rewrite its dependency to claim
that it is. A future registry migration must add a separate test that removes
the rewrite and installs each published package from a clean directory.

## Minimal source-first release process

Current state:

- GitLab CI creates one verification pipeline per merge request
  (`$CI_PIPELINE_SOURCE == "merge_request_event"`), without a duplicate
  feature-branch pipeline while an MR is open, and also runs on `main`,
  matching tags `vX.Y.Z`, and manual web pipelines. It runs full Linux
  verification and a Windows subset; every job runs on one Node 22.24.0
  runtime (container image on Linux, portable install on Windows) that
  satisfies the `>=22.19.0` floor of both packages, so no job switches Node
  mid-way. It packs tarballs to `/tmp/packs` for checks and runs the paired
  smoke test. There is no release job, artifact upload, or publish job.
- GitHub Actions runs the same verification on pushes to `main`, pull requests,
  and manual dispatch: each job sets up Node 22.24.0 once with
  `actions/setup-node` and keeps it for the root, provider and packed-smoke
  steps. It has no release trigger or release job.
- No npm publication, GitHub Release automation, provenance secrets, or
  multi-registry publishing exists.

Recommended minimal process for the source-first model:

1. Keep `main` green on the full Linux and Windows CI verification.
2. Update the version in both package manifests and `CHANGELOG.md` if a new
   version is being released.
3. Create an annotated tag on the exact tested commit and push the tag. The
   GitLab tag rule runs the existing verification pipeline on that commit;
   record the pipeline and mirror run results in the release notes.
4. Release notes state the commit SHA, tested Node/npm versions, CI results,
   and that installation is from the Git checkout only.
5. Do not add npm publication, automatic GitHub Releases, provenance secrets,
   or a multi-registry publish workflow. If downloadable packed tarballs are
   requested later, upload them from the verified tag pipeline together with
   checksums and label them as internal paired artifacts, not independent npm
   packages. GitHub/GitLab source archives already cover normal checkout use,
   so packed artifacts should be added only if they provide real offline or
   archival value.
