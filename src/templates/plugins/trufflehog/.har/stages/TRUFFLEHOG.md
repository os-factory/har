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
  `trufflesecurity/trufflehog` image (pinned in the stage script, pulled from
  Docker Hub on first use) with the work dir mounted read-only.

The stage fails fast with install hints when neither is available.

## Running

```bash
./.har/stages/secrets-trufflehog.sh <agent-id>
```

The stage scans the files git sees in the work dir, tracked and new, with
`.gitignore` respected. Ignored files (a local `.env`, `node_modules/`) and
HAR's own `.har/` folder are skipped, so the scan covers what could be
committed. It scans the working tree only. For git history, run
`trufflehog git file://.` by hand. A repo with nothing to scan passes with
`files_scanned: 0`.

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

Written to the **main repo root**, not the worktree:

| Path | Content |
|---|---|
| `.har/artifacts/secrets-trufflehog/report.json` | Every finding with detector, status, file, line, decoder and the provider rotation guide when there is one. Secret values are never written |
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
