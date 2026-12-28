# Releasing HAR

Maintainer guide for cutting `@osfactory/har` releases. Contributors should use [CONTRIBUTING.md](./CONTRIBUTING.md) for day-to-day development; coding agents should read [AGENTS.md](./AGENTS.md) first.

Releases are driven by [Conventional Commits](https://www.conventionalcommits.org/) on `main`. See [Commit messages](./CONTRIBUTING.md#commit-messages-required-for-releases) for the prefixes that bump semver.

## npm packages

| Package | Published? | Notes |
|---------|------------|-------|
| `@osfactory/har` | **Yes** | Public npm package; global `har` binary |
| `@har/control` | No | `"private": true`; Mission Control source in monorepo |
| `@har/schemas` | No | `"private": true`; consumed via monorepo path in `control/` |

## npm organization (`@osfactory`)

Maintainers must own the **`@osfactory`** scope on npm:

1. Sign in at [npmjs.com](https://www.npmjs.com/) as a project maintainer.
2. Create the **`@osfactory`** organization: [npmjs.com/org/create](https://www.npmjs.com/org/create) (free for public packages).
3. Add other maintainers under **Organization → Members**.
4. On `@osfactory/har` → **Settings → Trusted Publisher → GitHub Actions**, register organization `os-factory`, repository `har`, workflow `release.yml`, environment `npm-publish`. The release workflow publishes through npm Trusted Publishing (GitHub OIDC), so no npm token is stored.

The root `package.json` sets `"publishConfig": { "access": "public" }` so scoped publishes are public by default.

## Test a publish tarball locally

`prepublishOnly` runs `npm run build` automatically. To smoke-test the packed artifact before release:

```bash
npm run build
npm pack
npm install -g osfactory-har-*.tgz
har --help
npm uninstall -g @osfactory/har
rm osfactory-har-*.tgz
```

The tarball should contain `dist/` (bundled CLI + templates + prompts), `control/docker-compose*.yml`, plus `package.json`, `README.md`, `LICENSE`, and the changelog — not the Mission Control app source or test fixtures.

## Automated release pipeline

Maintainers do **not** hand-cut version tags. Merge conventional commits to `main`; the [Release workflow](.github/workflows/release.yml) runs on every push to `main` and, when semantic-release finds releasable commits:

1. Runs full CLI + Mission Control verification
2. Bumps `@osfactory/har`, `@har/control`, and `@har/schemas` to the same version (npm package prepared, **not** published yet)
3. Creates git tag `vX.Y.Z` and a **GitHub Release** (with CLI tarball + compose assets)
4. Pushes **`theosfactory/har-control`** to Docker Hub (`X.Y.Z`, `X.Y`, `X`, and `latest`)
5. Publishes `@osfactory/har` to **npm** only after the Docker push succeeds

If there is nothing to release, verify still runs and publish steps are skipped. If Docker publish fails, npm is **not** published for that tag (fix the image, then use [Publish Docker (manual)](.github/workflows/publish-docker.yml) and publish npm from the tag, or re-run the failed jobs).

## Prereleases and the 2.0.0 release

`next` is a prerelease branch ([release.config.cjs](release.config.cjs)): every
releasable merge into it publishes `X.0.0-next.N` to the npm `next` dist-tag and
Docker Hub, without moving `latest`. 2.0.0 is cut by merging `next` into `main`.

### Machine changelog (semantic-release)

Nothing changes in the tooling. semantic-release writes `CHANGELOG.md` and the
GitHub release body from the Conventional Commit titles on the branch, so every
squash-merge title must be conventional, and a breaking one must carry `!`
(`feat!: …`); a `BREAKING CHANGE:` footer in a PR's own commits is lost in the
squash.

- **Prereleases.** Each `2.0.0-next.N` gets its own section in `CHANGELOG.md` on
  `next`, listing only the commits since `2.0.0-next.(N-1)`, under
  *Features* / *Bug Fixes*, and *⚠ BREAKING CHANGES* when a title had `!`
  (only `2.0.0-next.1` so far). The GitHub prereleases carry the same text.
- **2.0.0.** On `main`, semantic-release lists the commits since the last release
  reachable from `main` (the latest 1.x). `next` lands on `main` with a **merge
  commit**, never a squash or a rebase, so `main` gets every commit of `next` with
  the same SHAs:
  - the 2.0.0 notes list every `feat` / `fix` of `next`, and the `feat!:` commits
    make it a major (the `chore(release)` commits are not listed);
  - `git blame` and `git bisect` keep pointing at the PR that made each change;
  - factory proofs are git notes on commit SHAs: a squash or a rebase gives
    `main` new SHAs that carry no proof.

  The generated notes are an index, not an explanation. After the release is cut,
  edit the GitHub release body to point at the upgrade guide:

  ```text
  Upgrading from 1.x: https://harproject.dev/docs/guides/upgrading-to-2-0/
  (what changes, what the upgrade does by itself, rollback). Requires
  @osfactory/otel-hook <pinned version> or newer; Mission Control image
  theosfactory/har-control:2.0.0.
  ```

### Merging between `main` and `next`

Squash a PR **into** a branch; never squash **between** long-lived branches.

| Merge | Method |
| --- | --- |
| A feature or fix PR into `next` or `main` | Squash, with a conventional title |
| `main` into `next` (bring 1.x fixes forward) | Merge commit |
| `next` into `main` (the 2.0.0 release) | Merge commit |

A squash between the two branches copies the content but leaves no merge link, so
git still sees them as diverged and the next merge reports conflicts on files that
are already identical. That happened twice before 2.0 (#549 and #646); a merge of
`main` with `git merge -s ours` recorded them as merged without changing `next`.
The repository must allow merge commits for these PRs.

### Human changelog

The curated summary is the **What's new in 2.0** section at the top of the
[upgrade guide](docs/src/content/docs/docs/guides/upgrading-to-2-0.md)
(`https://harproject.dev/docs/guides/upgrading-to-2-0/`). Write it, and check every
claim against `next`, before the `next` → `main` merge. The GitHub release body links
to it (the footer above, or an edit of the release after it is cut), and states:

- the minimum `@osfactory/otel-hook` version (`OTEL_HOOKS_VERSION` in
  `src/core/otel-hooks.ts`, which HAR installs);
- the Mission Control image, `theosfactory/har-control:2.0.0` (same version as the
  CLI; see [Version coupling](#version-coupling)).

The guide's URL is a contract: receivers send it in the
`Link: <…>; rel="deprecation"` header of their 1.x endpoints. Never move or redirect
the page; `docs/check-drift.mjs` fails if it goes.

### 2.0.0 release checklist

1. Bump `OTEL_HOOKS_VERSION` to the first published otel-hook release that has the
   session context and Codex rollout usage (`--codex-rollout-usage`), and check that
   HAR's hooks pass the flags it needs.
   Done: `OTEL_HOOKS_VERSION` is 0.21.0 (session context, Codex rollout usage,
   repository scopes, session-repository routing of unstamped events, a Claude
   Code turn that starts at its prompt, Claude Code usage per model request, a
   forked session that no longer counts its copied history twice, and worktree
   work contexts read from `work-context.json`, the prompt id on a submitted
   prompt, and a subagent's own session context file).
2. Write the **What's new in 2.0** section and update the rest of the upgrade guide
   on `next`; full-verify the docs harness.
3. If 1.x needs a last patch (for example the upgrade notice a 1.x CLI prints on a
   `Deprecation` header), release it from `main` before the merge, or add a `1.x`
   maintenance branch to `release.config.cjs` first: after 2.0.0, `main` releases
   only 2.x.
4. Run the [upgrade test](#test-the-upgrade-from-1x) from 1.31.0 against the
   commit you are about to release (`--to local`). No check may FAIL; update the
   [breaking changes](docs/src/content/docs/docs/guides/upgrading-to-2-0.md#breaking-changes)
   table for anything new it reports. Once 2.0.0 is on npm, run it again with
   the default target (`@osfactory/har@latest`).
5. Check that no user-facing install instruction targets a prerelease: this
   must print nothing (`next` is a development channel; the docs, README,
   skills and templates are written for the release):

   ```bash
   git grep -nE 'har@next|dist-tag next|next dist-tag' -- docs README.md src/templates .claude
   ```
6. Dry-run the release on `next` (**Release → Run workflow → Dry run**).
7. Merge `next` into `main` with a **merge commit** (see
   [Merging between `main` and `next`](#merging-between-main-and-next)), then
   edit the GitHub release body as above. Check that `2.0.0` reached npm (`latest`),
   Docker Hub (`theosfactory/har-control:2.0.0` and `latest`) and GitHub Releases.
8. Check that the docs site serves `https://harproject.dev/docs/guides/upgrading-to-2-0/`.
9. Only then may hosted receivers turn on the `Deprecation`, `Sunset` and `Link`
   headers of their 1.x endpoints, pointing at that URL (ADR 0005, section 7). The
   sunset comes no earlier than six months after 2.0.0.

### Test the upgrade from 1.x

`scripts/upgrade-test/run.sh` plays a 1.x user upgrading, in a sandbox: it installs
`@osfactory/har@1.31.0` (the last 1.x on npm), creates a small repository, onboards
it with a slot, verifies, commits and tears down; then it installs the 2.0 CLI under
test, runs `har env maintain --yes`, launches, verifies and commits.

```bash
scripts/upgrade-test/run.sh                       # 2.0 = @osfactory/har@latest (the release)
scripts/upgrade-test/run.sh --to 2.0.0            # 2.0 = a published version
scripts/upgrade-test/run.sh --to local            # 2.0 = a build of this checkout
scripts/upgrade-test/run.sh --to ./osfactory-har-2.0.0.tgz --keep
```

Until 2.0.0 is on npm, `@latest` is still 1.31.0 and the run stops with a message:
test a release candidate with `--to local` or a version.

It needs Node, npm, git and network access to npm; it never needs Docker. Every
command runs under `env -i` with a temp `HOME`, a private npm prefix and cache, a
`PATH` of node, npm, git and a `docker` stub that only logs, and
`HAR_CONTROL_DISABLED=true` with a dead `HAR_CONTROL_API_URL`; it checks that
`os.homedir()` is the sandbox before it runs anything. It runs two scenarios: a 1.x
user who turned telemetry off (no agent hooks) and one whose hooks 1.x registered.
It checks that:

- the upgrade works: verify and the commit gate pass on the 1.x harness;
- the real `HOME` is untouched (agent settings, `~/.har`, `~/.gitconfig`);
- no agent settings file is written without consent, every change made with
  consent is printed, and the user's own keys and hooks are kept;
- proofs stay off: no notes, trailers, attestation or `~/.har/factory-proof`;
- the commit gate stays as the repository configured it;
- each breaking change that applies to the repository shows up in the output.

Each check prints PASS, FAIL, N/A or PENDING. PENDING marks a check that waits for a
tracked change (`har env maintain` announcing 2.0 and asking before it turns
anything on, #640): its failure is reported but does not fail the run. Logs stay in
the sandbox directory it prints when a check fails, or with `--keep`.

## Maintainer secrets

| Secret | Used by |
|--------|---------|
| `DOCKERHUB_TOKEN` | Docker Hub publish for `theosfactory/har-control` (PAT with read/write on the repo) |
| `GITHUB_TOKEN` | GitHub Release (provided by Actions) |

npm needs no secret: `publish-npm` uses Trusted Publishing (see above).

Dry-run the next release from the Actions tab (**Release → Run workflow → Dry run**) or locally:

```bash
npm ci
GITHUB_TOKEN=... npx semantic-release --dry-run
```

## Version coupling

`@osfactory/har`, Mission Control (`control/`), and `@har/schemas` share one semver. [semantic-release](release.config.cjs) keeps them aligned:

1. `@semantic-release/npm` bumps root `package.json` with `npmPublish: false` (prepare only)
2. [`release/sync-package-versions.js`](release/sync-package-versions.js) syncs `control/` and `packages/schemas/`
3. `@semantic-release/github` creates git tag `vX.Y.Z` and the GitHub Release
4. The Release workflow `publish-docker` job pushes `theosfactory/har-control:X.Y.Z` (plus `X.Y`, `X`, and **`latest`**)
5. The `publish-npm` job publishes `@osfactory/har@X.Y.Z` to npmjs **after** Docker succeeds
6. Installed CLI reads its own `package.json` version and pulls `theosfactory/har-control:<same-version>` on `har control up`

Override with `HAR_CONTROL_IMAGE` / `HAR_CONTROL_IMAGE_TAG`, or use `har control up --build` / `HAR_CONTROL_BUILD=true` to build locally from a git checkout.

## Manual Docker publish

To publish the Mission Control image manually:

```bash
docker login
./release/publish-control-image.sh
```

Releases also publish via the Release workflow automatically. To republish an existing tag, use [Publish Docker](.github/workflows/publish-docker.yml) (workflow_dispatch; set **force** to rebuild if the version tag already exists) or `./release/publish-control-image.sh`.

Docker publish builds `linux/amd64` and `linux/arm64` in parallel on native runners (not QEMU), with per-platform GitHub Actions cache. If the exact `theosfactory/har-control:X.Y.Z` tag already exists, the build is skipped unless **force** is set.
