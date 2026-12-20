# Snyk scan (`snyk-scan` stage)

Installed by `har env add-plugin snyk`. The `snyk-scan` stage (kind `test`, tier
`full`) runs the Snyk CLI on the agent work dir on every `har env verify --full`
and fails when Snyk reports issues at or above the repo's threshold.

Ignore rules live in the repo's `.snyk` policy file and in the team's Snyk
organization, and the stage applies them as Snyk does in CI.

## Requirements

- **A Snyk account.** Every scan logs in to Snyk. Without a login the stage fails
  and says so.
- **A login on this machine,** one of:
  - a Snyk token (a personal token or a service account token). Export it as
    `SNYK_TOKEN` in the shell that runs `har`. Keep it out of `.har/harness.env`,
    which is committed. The CLI reads it from the environment, so it never appears
    on a command line.
  - the person's own login. They run `snyk auth` once, and the CLI keeps the login
    in its own configuration.
- **The Snyk CLI** at `HARNESS_SNYK_VERSION` (1.1310.0 by default). The stage uses
  `snyk` on PATH or `HARNESS_SNYK_BIN` at that version. Otherwise it downloads
  `https://downloads.snyk.io/cli/v<version>/snyk-<platform>` once (about 190 MB)
  into `~/.cache/har/snyk/<version>` and checks it against the SHA-256 Snyk
  publishes next to it.
- **Snyk Code turned on** in the Snyk organization, when `HARNESS_SNYK_PRODUCTS`
  includes `code`. It is off on a new account, and `snyk code test` then fails
  with "Snyk Code is not enabled (SNYK-CODE-0005)".

Each scan sends data to Snyk for analysis. Snyk Open Source sends the dependency
list, Snyk Code sends the source files, and Snyk IaC sends the IaC files. Scans
count against the Snyk plan's monthly test limits. The Free plan allows 200 Open
Source, 100 Code and 300 IaC tests a month on private repositories.

## What it runs

The stage scans the work dir as it is, installed dependencies included, the same
way CI scans after its install step. For each product in `HARNESS_SNYK_PRODUCTS`:

| Product | Command |
|---|---|
| `open-source` (default) | `snyk test [--severity-threshold] [--fail-on] [--all-projects] [--exclude] [--policy-path] [--org]` |
| `code` | `snyk code test [--severity-threshold] [--org]` |
| `iac` | `snyk iac test [--severity-threshold] [--policy-path] [--org]` |

Each command also writes its JSON result to
`.har/artifacts/snyk-scan/<product>.json`. Snyk's usage analytics are turned off
with `SNYK_DISABLE_ANALYTICS=1`.

Snyk Open Source reads `node_modules` or the lockfile for npm projects, so run the
repo's install before the first verify, as CI does.

## What fails the stage

| Check | Fails when |
|---|---|
| Login | Snyk rejects the token, or there is no token and no `snyk auth` login |
| CLI | the pinned release can't be downloaded or fails its SHA-256 check, or `HARNESS_SNYK_BIN` is at another version |
| Issues | a product exits 1, meaning Snyk found issues at or above the threshold that `--fail-on` counts |
| Scan | a product exits 2 (a failure such as an unknown org) or 3 (nothing Snyk can scan) |
| Settings | a setting below has a value it doesn't accept |

## Output

The stage prints a JSON summary with each product's exit code, the products that
found issues, and issue counts per product by severity. Snyk's full results are in
`.har/artifacts/snyk-scan/`, one JSON file per product, with the CLI log in
`snyk.log`.

## Settings (`.har/harness.env`)

| Setting | Default | Snyk CLI flag |
|---|---|---|
| `HARNESS_SNYK_VERSION` | `1.1310.0` | the release to run |
| `HARNESS_SNYK_PRODUCTS` | `open-source` | comma separated, from `open-source`, `code`, `iac` |
| `HARNESS_SNYK_SEVERITY_THRESHOLD` | all severities | `--severity-threshold` (`low`, `medium`, `high`, `critical`) |
| `HARNESS_SNYK_CODE_SEVERITY_THRESHOLD` | the setting above | `--severity-threshold` for Snyk Code (`low`, `medium`, `high`) |
| `HARNESS_SNYK_FAIL_ON` | all issues | `--fail-on` (`all`, `upgradable`, `patchable`), Open Source only |
| `HARNESS_SNYK_ORG` | the account's preferred org | `--org` |
| `HARNESS_SNYK_ALL_PROJECTS` | `0` | `1` adds `--all-projects` to Open Source |
| `HARNESS_SNYK_EXCLUDE` | none | `--exclude`, needs `HARNESS_SNYK_ALL_PROJECTS=1` |
| `HARNESS_SNYK_POLICY_PATH` | `.snyk` in the work dir | `--policy-path` |
| `HARNESS_SNYK_REPORT_ONLY` | `0` | `1` passes the stage when Snyk finds issues, with a note |
| `HARNESS_SNYK_BIN` | `snyk` on PATH | path to a `snyk` at `HARNESS_SNYK_VERSION` |

## Setting it up

Ask the person one question, once, at setup:

> Snyk scans need a Snyk login on this machine. Use your own Snyk login (run
> `snyk auth` once), or a Snyk token you export as `SNYK_TOKEN` in your shell?

## Running it like the repo's CI

When the repo already runs Snyk (`snyk/actions`, `snyk test` in a workflow, a
Jenkins or CircleCI Snyk step), its CI decides how this stage is set up. This
takes priority over any general instruction to make the stage pass. Copy it into
`.har/harness.env`:

| In CI | Setting |
|---|---|
| A pinned CLI (`snyk/actions/setup` with a version, `npm i -g snyk@<version>`) | `HARNESS_SNYK_VERSION=<version>` |
| `latest` or an unpinned action | keep the pinned default and move it when you choose to |
| `snyk test`, `snyk code test`, `snyk iac test` | `HARNESS_SNYK_PRODUCTS` (the same products) |
| `--severity-threshold` | `HARNESS_SNYK_SEVERITY_THRESHOLD`, or `HARNESS_SNYK_CODE_SEVERITY_THRESHOLD` when Code uses another level |
| `--fail-on` | `HARNESS_SNYK_FAIL_ON` |
| `--org` or `SNYK_CFG_ORG` | `HARNESS_SNYK_ORG` |
| `--all-projects` and `--exclude` | `HARNESS_SNYK_ALL_PROJECTS=1` and `HARNESS_SNYK_EXCLUDE` |
| `--policy-path` | `HARNESS_SNYK_POLICY_PATH` |
| `continue-on-error: true`, `\|\| true`, or the exit code ignored | `HARNESS_SNYK_REPORT_ONLY=1` |

What this stage doesn't copy yet. Report it to the person when CI uses it:

- `snyk container test` (image scans) and `snyk monitor` (snapshots sent to the Snyk dashboard)
- `--report` and the other flags that publish results to Snyk
- per-package-manager flags such as `--dev`, `--file`, `--package-manager` and `--detection-depth`

Report weak CI setups too, such as a Snyk step that never fails the build, a CI
that runs Snyk only on a schedule, or a `latest` CLI.

## Declining a finding

Ignores go in the repo's `.snyk` file (`snyk ignore --id=<issue>`) or in the Snyk
organization, reviewed like any other change to the gate.

## What was confirmed on a real account

The plugin was checked with Snyk CLI 1.1310.0 and a Snyk Free account (2026-12-20):

- Snyk Open Source passed with 0 issues on a project whose CI Snyk check passes
  at the same commit, and failed with exit 1 on a project with known
  vulnerabilities. The issue counts matched Snyk's own summary.
- With no login or a wrong token, the CLI prints "Authentication error
  (SNYK-0005)" and exits 2.
- With Snyk Code turned off in the organization, `snyk code test` prints "Snyk
  Code is not enabled (SNYK-CODE-0005)" and exits 2.
- With Snyk Code turned on, `snyk code test` failed with exit 1 on the same
  vulnerable project. Its SARIF levels (`error`, `warning`, `note`) gave the same
  high, medium and low counts as Snyk's own summary.

The Snyk IaC result fields used for the counts come from Snyk's documentation.
The counts are informational, and the stage passes or fails on the exit codes.
