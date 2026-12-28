# Cloudsmith package policy (`package-policy` stage)

Installed by `har env add-plugin cloudsmith`. The `package-policy` stage (kind
`test`, tier `full`) works with Cloudsmith. On every `har env verify --full` it
requests each package in the work dir's npm lockfile through the team's
Cloudsmith repository, the way CI's `npm ci` does, and fails naming each package
Cloudsmith blocks, quarantines or can't find, with the reason.

Teams that install through Cloudsmith keep their rules there. Deny policies
block named packages, vulnerability policies quarantine packages above a
severity, and CI installs through the Cloudsmith registry so a blocked package
fails the build. This stage gives the agent the same answer before the pull
request.

## Requirements

- **A Cloudsmith API key** that can read the repository. A personal API key or a
  service account key both work. Export it as `CLOUDSMITH_API_KEY` in the shell
  that runs `har`. Keep it out of `.har/harness.env`, which is committed. The
  stage also reads the Cloudsmith CLI's `credentials.ini` (the `[default]`
  section's `api_key`, written by `cloudsmith login`) from
  `~/.config/cloudsmith/`, `~/Library/Application Support/cloudsmith/` or
  `~/.cloudsmith/`. The key goes to Cloudsmith only, in request headers, and the
  stage removes it from its output and report.
- **An npm lockfile**, `package-lock.json` or `npm-shrinkwrap.json` at
  lockfileVersion 2 or 3 (npm 7 or later). The stage reads npm lockfiles. A repo
  on pnpm (`pnpm-lock.yaml`) or yarn (`yarn.lock`) gets an error that says so.
- **Node.js**, which runs the check. No Cloudsmith CLI or Python is needed.

## What it checks

1. Every package in the lockfile that comes from a registry, by name and
   version. Git, file and linked dependencies and packages bundled inside
   another package skip the registry in CI too, so the stage skips them.
2. For each one it requests the tarball from the Cloudsmith npm registry with a
   one-byte range and follows Cloudsmith's redirect. That download is enough for
   Cloudsmith to apply its policies and to cache the package from its upstream,
   exactly as a CI install does.
   - HTTP 200 or 206 means Cloudsmith serves it.
   - HTTP 403 means Cloudsmith refuses it. The stage asks the Cloudsmith API about the
     package. A quarantined package is reported with Cloudsmith's reason and its
     vulnerability count and highest severity. A package with no cached copy is
     reported as blocked by a deny policy.
   - HTTP 404 means the package is missing from the repository and its upstreams.
3. It waits for Cloudsmith's security scan of the served packages, then reports
   any that a vulnerability policy quarantined.

## Vulnerability scans finish after the first download

Deny policies act on the download itself. Vulnerability policies act once
Cloudsmith has cached and scanned a package, which happens after its first
download. So a CI install of a newly added package can succeed, and Cloudsmith
quarantines the package a little later. The next install then fails.

The stage closes that gap. After the downloads it checks every 5 seconds, for
up to `HARNESS_CLOUDSMITH_SCAN_WAIT` seconds (180 by default), until Cloudsmith
has finished scanning each served package. A package Cloudsmith already had is
checked with two repository listings per round (packages still being scanned
and quarantined packages), so a large lockfile costs a few API calls a round. A
package new to the repository is looked up on its own until Cloudsmith has a
record of it. A package whose scan just finished gets one more look, so the
policy decision has time to land. Packages Cloudsmith is still scanning when the
wait ends fail the stage, listed under `pending` with their Cloudsmith status.
Run the stage again once the scan finishes. With `HARNESS_CLOUDSMITH_SCAN_WAIT=0`
the stage skips the wait, as a plain CI install does, and adds a note saying so.

How long the wait takes depends on Cloudsmith's scan queue:

- Packages already scanned settle on the first look, so repeat runs and
  unchanged dependencies take one round. A 368-package lockfile took 14 seconds.
- A few new packages, such as an agent's dependency bump, settled within 20
  seconds on the account this plugin was checked against.
- A cold cache, the first time a whole lockfile goes through a repository,
  queues a scan for every package. On a trial account, 224 queued scans took
  over 10 minutes, so the first run ended with packages still pending and the
  next run passed. Run CI or the stage once on such a repository before relying
  on the result, or raise `HARNESS_CLOUDSMITH_SCAN_WAIT`.

## What fails the stage

| Check | Fails when |
|---|---|
| Deny policy | Cloudsmith refuses the download and has no cached copy |
| Vulnerability policy | Cloudsmith quarantined the package, before or during the run |
| Missing package | the repository and its upstreams have no such version |
| Scan still running | Cloudsmith is still scanning a package when `HARNESS_CLOUDSMITH_SCAN_WAIT` ends |
| Login | there is no API key, or Cloudsmith answers HTTP 401 |
| Network | the registry or API host can't be reached |
| Setup | there is no npm lockfile, no Cloudsmith repository, or a setting has a value it doesn't accept |

## Output

The stage prints a JSON summary with the repository, the registry, the lockfile,
counts (`allowed`, `blocked`, `quarantined`, `not_found`, `scan_pending`), each
violation with its reason, and the packages still being scanned.
`.har/artifacts/package-policy/report.json` holds the same summary plus every
package's HTTP status and Cloudsmith status.

## Settings (`.har/harness.env`)

| Setting | Default | What it sets |
|---|---|---|
| `HARNESS_CLOUDSMITH_REPO` | read from the registry URL | `<workspace>/<repository>` for the Cloudsmith API |
| `HARNESS_CLOUDSMITH_REGISTRY_URL` | the `.npmrc` `registry=` line, else `https://npm.cloudsmith.io/<workspace>/<repository>/` | the npm registry CI installs from |
| `HARNESS_CLOUDSMITH_API_URL` | `https://api.cloudsmith.io` | the Cloudsmith API |
| `HARNESS_CLOUDSMITH_PROJECT_DIR` | the work dir | the folder with the lockfile and `.npmrc`, relative to the work dir |
| `HARNESS_CLOUDSMITH_SCAN_WAIT` | `180` | seconds to wait for Cloudsmith's scan of served packages, `0` to skip the wait |

The stage reads `.npmrc` in `HARNESS_CLOUDSMITH_PROJECT_DIR` first, then in the
work dir. It uses the top-level `registry=` line when that line names a Cloudsmith
host. Scoped lines such as `@acme:registry=` cover one scope only, so the stage
leaves them aside.

## Setting it up

Ask the person one question, once, at setup:

> The Cloudsmith check needs an API key that can read the repository your CI
> installs from. Export it as `CLOUDSMITH_API_KEY` in your shell, or run
> `cloudsmith login` once?

## Running it like the repo's CI

The repo's CI decides how this stage is set up. This takes priority over any
general instruction to make the stage pass. Find how CI installs npm packages
and copy it into `.har/harness.env`:

| In CI | Setting |
|---|---|
| `.npmrc` with `registry=https://npm.cloudsmith.io/<workspace>/<repository>/` | nothing to set, the stage reads it |
| `npm config set registry <url>`, `actions/setup-node` with `registry-url`, or `NPM_CONFIG_REGISTRY` | `HARNESS_CLOUDSMITH_REGISTRY_URL=<url>` |
| a Cloudsmith custom domain in the registry URL | `HARNESS_CLOUDSMITH_REGISTRY_URL` and `HARNESS_CLOUDSMITH_REPO=<workspace>/<repository>` |
| `npm ci` in a subfolder (`working-directory`, `cd frontend`) | `HARNESS_CLOUDSMITH_PROJECT_DIR=<folder>` |
| `cloudsmith-io/cloudsmith-cli-action` with OIDC (`oidc-namespace`, `oidc-service-slug`, `export-auth-token`) | the key comes from the person's own login locally, see below |

Authentication in CI comes in three common shapes. The stage covers all three
with the person's own API key:

- An API key or service account key in a CI secret, written into `.npmrc` as
  `//npm.cloudsmith.io/<workspace>/<repository>/:_authToken=${CLOUDSMITH_API_KEY}`.
- The `cloudsmith-io/cloudsmith-cli-action` OIDC flow. With `export-auth-token:
  "true"` it exports a short-lived key as `CLOUDSMITH_API_KEY`, then CI runs
  `npm config set //npm.cloudsmith.io/<workspace>/<repository>/:_authToken
  "$CLOUDSMITH_API_KEY"`. The OIDC token exists inside CI only, so the person
  uses a key of their own.
- A read-only entitlement token in `.npmrc`. Entitlement tokens download
  packages and have no Cloudsmith API access, and the stage reads package status
  through the API, so it needs an API key with read access to the repository.

Report to the person what this stage leaves to CI:

- pnpm and yarn installs, and Cloudsmith formats other than npm
- scoped registries that send one scope to Cloudsmith and the rest elsewhere
- license policies, which Cloudsmith applies like the policies above and which
  this plugin has yet to be checked against

Report weak CI setups too, such as an install from `registry.npmjs.org` that
bypasses Cloudsmith, or a CI that ignores install failures.

## Declining a finding

Exceptions live in Cloudsmith. Change the policy, or release the package from
quarantine, in Cloudsmith, where the team reviews it. The stage reads the
result on its next run.

## What was confirmed on a real account

The plugin was checked on a Cloudsmith trial workspace on 2026-12-20, with a
private npm repository that proxies and caches `registry.npmjs.org`, a deny
policy on `event-stream` 3.3.6 and a vulnerability policy that quarantines npm
packages at High severity or above:

- `event-stream` 3.3.6 was refused with HTTP 403 on the download, and the stage
  reported it as blocked.
- `lodash` 4.17.20 downloaded with HTTP 200 the first time, then Cloudsmith
  scanned and quarantined it. Later downloads got HTTP 403, and the stage
  reported it as quarantined with 4 vulnerabilities, highest severity High.
- `axios` 0.21.1, never downloaded before, was served on the first request and
  quarantined while the stage waited, about 15 seconds later. The stage failed
  on it.
- `left-pad` 1.3.0, `ms` 2.1.3 and scoped packages such as `@isaacs/cliui` were
  served and scanned clean, and the stage passed them.
- The `koajs/koa` lockfile (381 entries, 368 distinct packages), installed
  through the repository by `har env launch`, passed once Cloudsmith had
  scanned every package. Adding `event-stream` 3.3.6, `lodash` 4.17.20 and two
  packages new to the repository (`minimist` 1.2.5 and `node-fetch` 2.6.0) to
  that lockfile failed the stage in 18 seconds. The two new packages were served
  on the first request and quarantined during the wait (Critical and High).
- A wrong key got HTTP 401 from both the registry and the API.
