# TruffleHog secrets scan: authoring & adaptation guide

The `secrets-trufflehog` stage runs [TruffleHog](https://github.com/trufflesecurity/trufflehog)
on the files in the agent's work dir and fails when it finds a secret. TruffleHog
has 800+ detectors for provider keys and tokens (cloud, SaaS, payment, chat),
private keys, and URLs or connection strings with embedded passwords.

By default the scan is offline. TruffleHog can also check whether each secret it
finds is live by sending it to the provider. That is off until you turn it on
(see [Verification](#verification)).

## Prerequisite

Either of these:

- **`trufflehog` on PATH.** `brew install trufflehog`, or a binary from
  [the releases page](https://github.com/trufflesecurity/trufflehog/releases).
  To use a pinned binary that is not on PATH, set `HARNESS_TRUFFLEHOG_BIN` in
  `.har/harness.env` to its path.
- **Docker running.** Without `trufflehog` on PATH, the stage runs the official
  `trufflesecurity/trufflehog` image (pulled from Docker Hub on first use) with
  the work dir mounted read-only, running as your user, 2 CPUs and `HARNESS_TRUFFLEHOG_MEMORY_MB` of
  memory (default 2048; TruffleHog used about 300 MB on the repos it was tested
  on).

The stage runs TruffleHog 3.100.2 unless `HARNESS_TRUFFLEHOG_VERSION` says
otherwise. An installed `trufflehog` at another version is not used: the stage
runs the image for the version set instead, and logs both versions.

The stage fails fast with install hints when neither is available.

## Running

```bash
./.har/stages/secrets-trufflehog.sh <agent-id>
```

By default the stage scans the files git sees in the work dir, tracked and new,
with `.gitignore` respected. Ignored files (a local `.env`, `node_modules/`) and
HAR's own `.har/` folder are skipped, so the scan covers what could be
committed. A repo with nothing to scan passes with `files_scanned: 0`.

With `HARNESS_TRUFFLEHOG_SINCE` set to a git ref (for example `origin/main`), the
stage scans what a pull request from this branch would contain instead: every
commit since the branch left that ref (`trufflehog git --since-commit`), plus the
files changed but not yet committed. That is what the TruffleHog GitHub Action
scans on a pull request. Old test data elsewhere in the repo is not scanned, and
a secret added and removed again on the branch is still found. The same
exclusions apply. If the ref has no commit in common with HEAD (not fetched, or
a shallow clone), the stage fails and says so. TruffleHog 3.95.2 can't scan
commits in a git worktree (HAR's usual slot); 3.95.9 and later can. The stage
fails with that hint when it happens. To keep an older version anyway, run
`har worktree off` so slots run in the checkout itself, and tell the person.

A file TruffleHog can't read (permission denied, for example) fails the stage
with `status: "error"` naming the file (`--fail-on-scan-errors`).

The stage joins the `verify` line at `quick`, so it runs on every verify.

## Offline by default

With verification off (the default) the stage passes `--no-verification` and
`--no-update`, so TruffleHog checks for no updates and sends no secret anywhere.
With Docker, the container also runs with `--network none`.

## Verification

Set this in `.har/harness.env` to turn it on:

```bash
HARNESS_TRUFFLEHOG_VERIFY=1
```

Each found secret is then sent to the service it belongs to, and TruffleHog
reports it as `verified` (the service accepted it), `unverified` (the service
rejected it) or `unknown` (the check itself failed, for example a timeout).
What is sent, and where:

- **Provider keys and tokens.** The detector calls that provider's own API with
  the secret, usually a read-only "who am I" request. A GitHub token, for
  example, goes to `https://api.github.com/user` in the `Authorization` header.
- **URLs with embedded credentials.** The `URI` detector sends an HTTP GET to
  the URL it found, with the username and password in it, then once more
  without them to compare.
- **Connection strings.** Detectors such as `Postgres`, `MongoDB`, `Redis`,
  `JDBC`, `FTP` and `LDAP` log in to the host named in the string.

The last two groups connect to whatever host the found string names, which can
be an internal server or a production database. Only turn verification on for
repos where that is acceptable, and on machines allowed to reach those hosts.
In Docker mode the container then uses Docker's default network. The stage
never adds custom verifier endpoints (`--verifier`).

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/secrets-trufflehog/report.json` | Every finding with detector, status, file, line, commit (when found in a commit), decoder and the provider rotation guide when there is one. Secret values are never written |
| `.har/artifacts/secrets-trufflehog/trufflehog.log` | TruffleHog stderr, for tool errors |

The stage prints a JSON summary to stdout: `status`, `verification`,
`files_scanned`, `files_excluded`, `findings_count`, `by_status` and the first 50
findings, verified ones first. Exit code 0 = pass, 1 = findings or a tool error
(`status: "error"` and an `error` message in the JSON).

## Accepting known findings

- **One line.** Add a `trufflehog:ignore` comment on the line with the secret,
  for example `# trufflehog:ignore`.
- **Whole files or folders.** List path regexes in `.trufflehog-exclude-paths`
  at the repo root, one per line, matched against the repo-relative path.
  Blank lines and lines starting with `#` are skipped. Set
  `HARNESS_TRUFFLEHOG_EXCLUDE` in `.har/harness.env` to use another file.

  ```text
  # test data with fake keys
  ^tests/fixtures/
  \.snap$
  ```

- **Which results fail.** `HARNESS_TRUFFLEHOG_RESULTS` is passed to TruffleHog's
  `--results`, a comma list of `verified`, `unknown`, `unverified` and
  `filtered_unverified`. The default reports `verified,unknown,unverified`.
  With verification on, `HARNESS_TRUFFLEHOG_RESULTS=verified,unknown` fails only
  on secrets that are live or could not be checked. With verification off every
  result is `unverified`, so the stage refuses a list without it.

Prefer moving a real secret into the environment and rotating it over accepting
it. The `rotation_guide` link on a finding explains how for most providers.

## Running it like the repo's CI

When the repo already runs TruffleHog (usually the `trufflesecurity/trufflehog`
action, sometimes `trufflehog` in a workflow `run:` or a pre-commit hook), its CI
decides how this stage is set up. This takes priority over any general
instruction to make the stage pass. Copy the CI setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| The action on pull requests (`base`/`head`, or its defaults) | `HARNESS_TRUFFLEHOG_SINCE=origin/main` (the branch pull requests target) |
| `base:` set to a branch name such as `main` | `HARNESS_TRUFFLEHOG_SINCE=origin/main`. In a pull request checkout CI can't resolve the bare name, logs `unable to resolve ref`, and scans nothing. Tell the person |
| `version:` input set to a release such as `3.100.2` | `HARNESS_TRUFFLEHOG_VERSION=3.100.2` |
| No `version:` input, or `version: latest` | The `trufflehog_version` in the `finished scanning` line of the latest CI log, else the newest TruffleHog release. The action runs the newest release at each run, whatever its own tag (`@v3.95.2`, `@main` or a commit) |
| `extra_args:` such as `--exclude-detectors=Lob` or `--include-detectors=...` | `HARNESS_TRUFFLEHOG_ARGS="--exclude-detectors=Lob"` |
| `--results=verified,unknown` or `--only-verified` in `extra_args` | `HARNESS_TRUFFLEHOG_RESULTS=verified,unknown` (or `verified`), only with verification on |
| Verification: on in the action unless `extra_args` has `--no-verification` | `HARNESS_TRUFFLEHOG_VERIFY=1`, only after asking |
| `--exclude-paths=file` | the same regexes in `.trufflehog-exclude-paths` |

The action verifies findings by default, so most repos that run it fail only on
live or unchecked secrets. Before setting `HARNESS_TRUFFLEHOG_VERIFY=1`, ask the
person one question: "Your CI checks each secret TruffleHog finds against the
service it belongs to. Do the same here? Each secret found on your machine would
be sent to that service, and URLs or connection strings would be tried against
the host they name." Save the answer in `.har/harness.env` either way. With
verification off, `HARNESS_TRUFFLEHOG_RESULTS` must include `unverified`, so
the stage may fail on test values CI lets through: accept them with
`trufflehog:ignore` or `.trufflehog-exclude-paths`, and tell the person.

Report to the person, without changing it, any CI setup that looks weak: a
scan only on pushes to the default branch, `--only-verified` (unverifiable
leaks never fail), or detectors excluded without a reason. When the repo doesn't
run TruffleHog, keep the defaults.

## TruffleHog or Gitleaks

Both scan for hardcoded secrets, and both can run in the same repo (their stages
are `secrets-trufflehog` and `secrets-scan`).

- **Gitleaks** is regex rules in one small binary, tuned in `.gitleaks.toml`,
  with fingerprint baselines in `.gitleaksignore` and a history scan built into
  its stage. Pick it for a fast, fully offline gate with fine-grained rule
  control.
- **TruffleHog** has many more provider-specific detectors, decodes base64 and
  other encodings, and can verify findings so a team fixes live secrets first.
  Pick it when you want broader coverage or to know which leaks are real.
