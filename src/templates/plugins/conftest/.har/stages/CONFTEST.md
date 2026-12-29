# Conftest policy check: authoring & adaptation guide

The `policy-check` stage runs [Conftest](https://github.com/open-policy-agent/conftest)
on the config files in the agent's work dir with the repo's own policies, and
fails when Conftest would fail the repo's CI. Conftest evaluates Open Policy
Agent rules written in Rego against Kubernetes manifests, Terraform, GitHub
workflows, Dockerfiles, JSON, YAML, HCL, TOML and other formats. Each rule
returns `deny` (a failure), `warn` (a warning) or nothing (a pass).

## Prerequisite

The stage needs the Conftest release `HARNESS_CONFTEST_VERSION` names (default
0.71.1). It looks for it in this order.

- **`HARNESS_CONFTEST_BIN`**, or **`conftest` on PATH**, used only when it
  reports that version. The stage logs why it skips one at another version.
- **The release download.** The stage downloads the release archive for this
  machine from GitHub once into `~/.cache/har/conftest/<version>` (under
  `$XDG_CACHE_HOME` when that is set), about 22 MB. It checks the archive
  against the SHA-256 the release's `checksums.txt` lists for it, or against
  `HARNESS_CONFTEST_SHA256` when the repo pins one, and refuses an archive that
  doesn't match. Delete the folder to download again.

The stage fails fast with a hint when it can't get the binary. Conftest sends
nothing anywhere unless the options pull policies from a remote (`--update`).

## Files and policies

`HARNESS_CONFTEST_FILES` is required. Set it to the files, folders or globs the
repo's CI passes to `conftest test`, separated by spaces, such as
`.github/workflows/*.y*ml deploy/`. The stage expands the globs in the work dir
the way CI's shell does and drops a glob that matches nothing, with a note. A
folder is checked recursively. `**` is refused, since the stage's shell (bash
3.2 on macOS) doesn't expand it; name the folder instead.

Conftest reads policies from `policy/` by default, or from the folders
`--policy` names in `HARNESS_CONFTEST_ARGS`. A `conftest.toml` in the work dir
sets the same options, as in CI.

## Running

```bash
./.har/stages/policy-check.sh <agent-id>
```

The stage runs `conftest test` from the work dir with the options in
`HARNESS_CONFTEST_ARGS` and JSON output. Pass or fail comes from Conftest's
exit code, as in CI.

| Conftest exit | Meaning | Stage |
|---|---|---|
| 0 | No failures (warnings are reported) | pass |
| 1 | Policy failures, or warnings with `--fail-on-warn` | fail |
| 2 | Failures with `--fail-on-warn` | fail |
| 1, with no results | A policy that doesn't parse, a file that can't be read, no policies found | error |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/policy-check/report.json` | Conftest's JSON results, per file and namespace |
| `.har/artifacts/policy-check/conftest.log` | The command, its exit code and Conftest's errors |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `options`,
`files_checked`, `successes_count`, `failures_count`, `warnings_count`,
`exceptions_count`, `reason`, and the first 50 failures and warnings with their
file, namespace, rule and message. Exit code 0 means pass and 1 means fail or
error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Warnings.** `warn` rules are reported and pass, unless `--fail-on-warn` is
  in `HARNESS_CONFTEST_ARGS`.
- **Accept a reviewed failure.** Add an exception to the policy (an
  `exception` rule naming the `deny` rule), as Conftest documents. Exceptions
  are counted in `exceptions_count`.
- **Namespaces.** `--namespace` or `--all-namespaces` pick which packages run.
- **Report only.** `--no-fail` reports failures without failing the stage, for
  a CI step that uses it.

## Running it like the repo's CI

When the repo already runs Conftest (a workflow step, a script CI calls, a
pre-commit hook), its CI decides how this stage is set up. This takes priority
over any general instruction to make the stage pass. Copy the CI setup into
`.har/harness.env`.

| In CI | Setting |
|---|---|
| The files, folders and globs after `conftest test` | `HARNESS_CONFTEST_FILES=".github/workflows/*.y*ml deploy"` |
| `--policy`, `--namespace`, `--all-namespaces`, `--rego-version`, `--parser`, `--combine`, `--data`, `--ignore`, `--strict`, `--fail-on-warn`, `--no-fail` | `HARNESS_CONFTEST_ARGS="--policy .github/conftest/rules --rego-version v0"` |
| `CONFTEST_POLICY`, `CONFTEST_NAMESPACE` and other `CONFTEST_*` variables on the step | The matching option in `HARNESS_CONFTEST_ARGS`, such as `--policy` and `--namespace` |
| The release CI downloads (`conftest_<version>_Linux_x86_64`, a `setup-conftest` action input, a container tag) | `HARNESS_CONFTEST_VERSION=0.67.0` |
| A SHA-256 CI checks the download against | `HARNESS_CONFTEST_SHA256=<that checksum for this machine's archive>` |

CI checksums are for the Linux archive, so copy one only when it matches this
machine's archive (listed in the release's `checksums.txt`). Output options
(`-o github`, `--quiet`, `--no-color`) are dropped with a note, since the stage
writes JSON. Quotes in `HARNESS_CONFTEST_ARGS` work as in the CI command.

The stage runs one `conftest test`. When CI runs several with different
policies or namespaces, copy the one that checks what the agent changes, and
tell the person about the others. `conftest verify` (the policies' own unit
tests) is a separate CI step that the stage doesn't run. CI that checks only the
files a pull request changes runs here on the files `HARNESS_CONFTEST_FILES`
names.

Report to the person, without changing it, any CI setup that looks weak, such as
`--no-fail`, a step with `continue-on-error`, or policies pulled from a remote
on every run. When the repo doesn't run Conftest, start with its `policy/`
folder and the files those policies were written for.

## Conftest and other scanners

Conftest runs only the team's own rules. For ready-made rules on the same files,
`checkov` and `trivy` scan Terraform, Kubernetes and Dockerfiles, `hadolint`
lints Dockerfiles, and `actionlint` and `zizmor` check GitHub workflows.
