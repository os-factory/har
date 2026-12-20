# actionlint workflow check adaptation guide

The `workflow-lint` stage runs [actionlint](https://github.com/rhysd/actionlint)
on the GitHub Actions workflows in the agent's work dir and fails when actionlint
reports a problem. actionlint catches workflow syntax errors, type errors in
`${{ }}` expressions, unknown runner labels, wrong or missing action inputs,
untrusted input used in scripts, bad cron and glob patterns, and, when ShellCheck
and pyflakes are installed, problems in `run:` scripts.

## Prerequisite

None to install by hand. The stage runs actionlint 1.7.12 unless
`HARNESS_ACTIONLINT_VERSION` says otherwise, and finds it in this order:

1. `HARNESS_ACTIONLINT_BIN` (a path, relative to the repo or absolute). It must
   report the version set, or the stage stops with an error.
2. `actionlint` on PATH, when it reports the version set. Another version is
   skipped, and the stage logs both.
3. The release in `~/.cache/har/actionlint/<version>/`. On first use the stage
   downloads it from the
   [GitHub release](https://github.com/rhysd/actionlint/releases) (about 2 MB)
   and checks its SHA-256 against the release's checksums file. A failed download
   or a checksum mismatch fails the stage.

actionlint itself works offline and needs no account or token.

## ShellCheck and pyflakes on `run:` scripts

actionlint hands each `run:` script to [ShellCheck](https://www.shellcheck.net/)
(shell steps) and [pyflakes](https://github.com/PyCQA/pyflakes) (`shell: python`
steps) when it finds them, and skips them silently when it doesn't. This matters
for parity with CI. GitHub's ubuntu runners have ShellCheck preinstalled
(0.9.0 on ubuntu-24.04) and no pyflakes; the `rhysd/actionlint` Docker image,
`reviewdog/action-actionlint` and `raven-actions/actionlint` bring both. A
laptop without ShellCheck passes workflows that CI then fails.

The stage looks for them the way actionlint does (`shellcheck` and `pyflakes`
on PATH, or the commands set below), passes actionlint the path it found, and
reports in the JSON result whether each one ran (`shellcheck.active`,
`pyflakes.active`) and its version. When ShellCheck was not found the result
carries a `note` saying `run:` scripts went unchecked.

`HARNESS_ACTIONLINT_REQUIRE=shellcheck` (or `shellcheck,pyflakes`) makes a
missing tool fail the stage with an install hint instead. Set it whenever the
repo's CI runs them.

| Setting | Effect |
|---|---|
| `HARNESS_ACTIONLINT_SHELLCHECK` | ShellCheck command or path (default `shellcheck`), or `off` to skip it like CI's `-shellcheck=` |
| `HARNESS_ACTIONLINT_PYFLAKES` | pyflakes command or path (default `pyflakes`), or `off` to skip it like CI's `-pyflakes=` |
| `HARNESS_ACTIONLINT_SHELLCHECK_OPTS` | Passed to ShellCheck as `SHELLCHECK_OPTS`, for example `--exclude=SC2086` |
| `HARNESS_ACTIONLINT_REQUIRE` | `shellcheck`, `pyflakes` or both, comma separated: fail when one is missing |

`SHELLCHECK_OPTS` from your own shell never reaches ShellCheck. Only
`HARNESS_ACTIONLINT_SHELLCHECK_OPTS` does, so every run uses the repo's setting.
Install them with `brew install shellcheck` or `apt-get install shellcheck`, and
`pipx install pyflakes`.

## Running

```bash
./.har/stages/workflow-lint.sh <agent-id>
```

By default actionlint checks every `.yml` and `.yaml` file in
`.github/workflows/` and its subfolders, new files included, and reads `.github/actionlint.yaml` or
`.github/actionlint.yml` itself. A repo with no workflow files passes with a
`note` saying there was nothing to check, since actionlint and CI would have
nothing to check either.

## Artifacts

Written to the **main repo root**:

| Path | Content |
|---|---|
| `.har/artifacts/workflow-lint/actionlint.json` | actionlint's JSON report (`-format '{{json .}}'`): message, file, line, column, rule kind, snippet |
| `.har/artifacts/workflow-lint/actionlint.log` | actionlint stderr, for fatal errors such as a broken config file |

The stage prints a JSON summary to stdout with `status`, `outcome`, `version`,
the `settings` used, `shellcheck` and `pyflakes` (active, path, version),
`exit_code`, `errors_count`, `by_kind` (problems per rule kind, such as
`expression`, `runner-label`, `shellcheck`) and the first 50 problems. Exit code
0 means pass. Exit code 1 means actionlint found problems (`outcome: "failed"`)
or could not run (`outcome: "error"` with an `error` message). actionlint's own
exit codes map like this:

| actionlint exit | Stage |
|---|---|
| 0, no problems | pass |
| 1, problems found (a workflow that is invalid YAML is one) | fail, `outcome: "failed"` |
| 2, invalid flags | fail, `outcome: "error"` |
| 3, fatal error (broken config file, invalid `-ignore` regex, missing file) | fail, `outcome: "error"` |

## Accepting known problems

- **In the config file.** `.github/actionlint.yaml` lists custom runner labels
  (`self-hosted-runner.labels`), known config variables (`config-variables`) and
  per-path ignore patterns (`paths`). actionlint reads it in every run, so local
  runs and CI stay in step. See
  [the configuration docs](https://github.com/rhysd/actionlint/blob/main/docs/config.md).
- **By message.** `HARNESS_ACTIONLINT_IGNORE` is one regular expression, matched
  against each problem message like actionlint's `-ignore`. Join several CI
  patterns with `|`, for example `HARNESS_ACTIONLINT_IGNORE='SC2086|label "gpu" is unknown'`.
- **In a script.** ShellCheck's own `# shellcheck disable=SC2086` comment inside
  the `run:` script.
- **Report only.** `HARNESS_ACTIONLINT_REPORT_ONLY=1` keeps the problems in the
  report and passes the stage, with `outcome: "failed"` and a `note`.

## Running it like the repo's CI

When the repo already runs actionlint (a bare `actionlint` in a workflow `run:`,
the `download-actionlint.bash` script, the `rhysd/actionlint` Docker image,
`reviewdog/action-actionlint`, `raven-actions/actionlint`, or the `actionlint`
pre-commit hook), its CI decides how this stage is set up. This takes priority
over any general instruction to make the stage pass. Copy the CI setup into
`.har/harness.env`:

| In CI | Setting |
|---|---|
| actionlint version (`download-actionlint.bash 1.7.10`, `rhysd/actionlint:1.7.10`, raven's `version:`, the pre-commit `rev:`, a `go install ...@v1.7.10`) | `HARNESS_ACTIONLINT_VERSION=1.7.10` |
| `-config-file path` | `HARNESS_ACTIONLINT_CONFIG=path` (relative to the repo) |
| `-ignore 'pattern'`, repeated | `HARNESS_ACTIONLINT_IGNORE`, one regex joining the patterns (see Accepting known problems) |
| The `actionlint` pre-commit hook (it passes every workflow file, which is the default) | Nothing to set |
| File arguments or globs (`actionlint .github/workflows/ci.yml`, raven's `files:`) | `HARNESS_ACTIONLINT_FILES='.github/workflows/ci.yml .github/workflows/release-*.yml'` (space separated, globs expanded in the repo) |
| Runs on a GitHub ubuntu runner, plain binary | `HARNESS_ACTIONLINT_REQUIRE=shellcheck` |
| `rhysd/actionlint` Docker image, `reviewdog/action-actionlint`, `raven-actions/actionlint` (default inputs) | `HARNESS_ACTIONLINT_REQUIRE=shellcheck,pyflakes` |
| `-shellcheck=` or raven's `shellcheck: false` | `HARNESS_ACTIONLINT_SHELLCHECK=off` |
| `-pyflakes=` or raven's `pyflakes: false` | `HARNESS_ACTIONLINT_PYFLAKES=off` |
| `-shellcheck=/path/to/shellcheck`, `-pyflakes=...` | `HARNESS_ACTIONLINT_SHELLCHECK=...`, `HARNESS_ACTIONLINT_PYFLAKES=...` |
| `SHELLCHECK_OPTS` in the step's `env:` | `HARNESS_ACTIONLINT_SHELLCHECK_OPTS` |
| Never fails CI: reviewdog's `fail_level: none` (its default), raven's `fail-on-error: false`, `continue-on-error: true`, or a command that drops actionlint's exit code | `HARNESS_ACTIONLINT_REPORT_ONLY=1` |

Some CI setups need a closer look:

- `download-actionlint.bash` with no version argument installs the version
  written in that script on the branch it is fetched from. Read it there.
- `reviewdog/action-actionlint` installs its own actionlint build, pinned in its
  `scripts/install-actionlint.sh` for each action release (recent releases pull
  it from the `kjanat/actionlint` fork, which numbers its own releases, 1.17.1
  today). The stage can only run rhysd releases. Keep the default version and
  report the difference.
- `latest` (raven's default, `rhysd/actionlint:latest`) moves with each release.
  Set the release that is current today and report that CI floats.

Not copied, so report them to the person:

- reviewdog's `filter_mode` (by default only files changed in the pull request
  are reported). The stage reports every workflow.
- The ShellCheck and pyflakes versions CI has. The stage uses the ones found on
  this machine and records their versions in the result.
- Annotations, problem matchers, SARIF uploads and PR comments. The stage only
  writes its report.

Report to the person, without changing it, any CI setup that looks weak:
actionlint in report-only mode, ShellCheck turned off, an `-ignore` pattern or
config `paths` entry that hides a whole rule kind, file arguments that leave
workflows out, or a floating `latest` version. When the repo doesn't run
actionlint, keep the defaults.
