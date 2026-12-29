# oasdiff OpenAPI check: authoring & adaptation guide

The `openapi-check` stage runs [oasdiff](https://github.com/oasdiff/oasdiff)
`breaking` on the OpenAPI spec in the agent's work dir, and fails when oasdiff
would fail the repo's CI. oasdiff compares the slot's spec with the spec at the
point where the slot's branch left the base branch, and sorts each change that
can break an API client by severity.

- **`ERR`**: a change that breaks clients, such as a removed endpoint, a request
  parameter that became required, or a response value outside the range it
  had.
- **`WARN`**: a change that may break clients, such as a changed request
  parameter pattern.
- **`INFO`**: a change worth knowing about that breaks nothing.

## Prerequisite

The stage needs the oasdiff release `HARNESS_OASDIFF_VERSION` names (default
1.46.0). It looks for it in this order.

- **`HARNESS_OASDIFF_BIN`**, or **`oasdiff` on PATH**, used only when it reports
  that version. The stage logs why it skips one at another version.
- **The release download.** The stage downloads the release archive for this
  machine from GitHub once into `~/.cache/har/oasdiff/<version>` (under
  `$XDG_CACHE_HOME` when that is set), about 15 MB. It checks the archive
  against the SHA-256 the release's `checksums.txt` lists for it, or against
  `HARNESS_OASDIFF_SHA256` when the repo pins one, and refuses an archive that
  doesn't match. Delete the folder to download again.

oasdiff runs on this machine and uploads nothing. `--open`, which uploads the
comparison to oasdiff.com, is refused.

## The comparison

CI compares with the base branch, through a git ref such as
`origin/main:openapi.yaml`, a file `git show` wrote, or the raw file URL on the
default branch. The stage compares with the commit where the slot's branch left
the base branch (`git merge-base HEAD <base>`), exported from the repo's own git
history with `git archive` into a temporary folder, so a spec that `$ref`s other
files resolves as in CI's checkout. Everything the slot changed is checked,
committed or not, and nothing is fetched (a partial clone fetches the files it
lacks, as git does for any checkout).

The base branch is `HARNESS_OASDIFF_AGAINST` when set (such as `origin/main` or
`origin/release-2`), otherwise the remote's default branch, `origin/main`,
`origin/master`, `main` or `master`, the first that exists. The base spec is
`HARNESS_OASDIFF_BASE_SPEC` when the spec moved, otherwise
`HARNESS_OASDIFF_SPEC`. A spec that doesn't exist at the base is new, so it
passes with a note.

## Running

```bash
./.har/stages/openapi-check.sh <agent-id>
```

The stage runs `oasdiff breaking <base spec> <HARNESS_OASDIFF_SPEC>` from the
work dir with JSON output and the options in `HARNESS_OASDIFF_ARGS`. oasdiff
reads the repo's `.oasdiff.yaml` (or `.yml`, `.json`, `.toml`, or the older
`oasdiff.yaml`) from the work dir itself, as in CI.

The severity that fails is `HARNESS_OASDIFF_FAIL_ON` when set, otherwise the
`fail-on` in the repo's oasdiff config (or the file `--config` or
`OASDIFF_CONFIG` names), otherwise `ERR`. `MISSING-VERSION-BUMP` fails only on
breaking changes that come without a major version increase in `info.version`.

| oasdiff exit | Meaning | Stage |
|---|---|---|
| 0 | No change at the fail-on severity | pass |
| 1 | A change at the fail-on severity or above | fail |
| 100 and up | An error: a spec that doesn't parse, a bad option or config file | error |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/openapi-check/report.json` | The base used, the fail-on severity and every change |
| `.har/artifacts/openapi-check/oasdiff.log` | The command, its exit code and oasdiff's output |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `spec`, the base
(`against`: branch and commit), `fail_on` and where it came from
(`fail_on_from`), `changes_count`, `errors_count`, `warnings_count`,
`info_count`, `reason`, and the first 50 changes with level, check id, text,
operation, path, file and line. Exit code 0 means pass and 1 means fail or
error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Severity.** `HARNESS_OASDIFF_FAIL_ON` or `fail-on` in `.oasdiff.yaml`.
- **One check.** `severity-levels` in `.oasdiff.yaml` (or `--severity-levels`)
  raises a check to `err` or turns it off with `none`, as in CI.
- **One known change.** `err-ignore` and `warn-ignore` files list changes to
  accept, as in CI.
- **Some paths.** `--match-path` and `--unmatch-path` in `HARNESS_OASDIFF_ARGS`.
- **An intended breaking change.** Tell the person the change is breaking and
  why it is needed. Adding it to the ignore file is their decision.

## Running it like the repo's CI

When the repo already runs oasdiff (a workflow step, `oasdiff/oasdiff-action`,
a script CI calls), its CI decides how this stage is set up. This takes
priority over any general instruction to make the stage pass. Copy the CI setup
into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `oasdiff/oasdiff-action/breaking` `revision:`, or the second spec on `oasdiff breaking` | `HARNESS_OASDIFF_SPEC=api/openapi.yaml` |
| `base:` naming another path (`origin/main:old/openapi.yaml`) | `HARNESS_OASDIFF_BASE_SPEC=old/openapi.yaml` |
| `base:` on a branch other than the default (`origin/v2:openapi.yaml`, a raw URL on `v2`) | `HARNESS_OASDIFF_AGAINST=origin/v2` |
| `fail-on:` on the action, or `--fail-on` on the command | `HARNESS_OASDIFF_FAIL_ON=WARN` (leave it unset when `.oasdiff.yaml` sets `fail-on`) |
| `composed: true`, `--composed` with globs | `HARNESS_OASDIFF_ARGS=--composed` and the glob in `HARNESS_OASDIFF_SPEC` |
| `config:`, `--severity-levels`, `--err-ignore`, `--warn-ignore`, `--match-path`, `--flatten-allof`, `--include-path-params`, `allow-external-refs: false` | `HARNESS_OASDIFF_ARGS="--allow-external-refs=false --err-ignore oasdiff-err-ignore.txt"` |
| The version: the action's oasdiff image (`tufin/oasdiff:v1.46.0` in its Dockerfile at the pinned commit), `go install ...@v1.11.7`, or a pinned download | `HARNESS_OASDIFF_VERSION=1.11.7` |
| A SHA-256 CI checks the download against | `HARNESS_OASDIFF_SHA256=<that checksum for this machine's archive>` |

`--format`, `--fail-on`, `--open` and `--fetch` are refused in
`HARNESS_OASDIFF_ARGS`: the stage sets the output itself, the severity goes in
`HARNESS_OASDIFF_FAIL_ON`, and nothing is uploaded or fetched. The action's
`review`, `github-token`, `oasdiff-token` and `output-to-file` inputs are about
CI's PR comment, so leave them out. `oasdiff changelog` and `oasdiff diff`
steps report and never fail, so leave them out too.

CI that compares GitHub's merge commit with `github.event.pull_request.base.sha`
can also count changes the base branch made after that commit, when the merge
was made on a newer base. The stage compares with the merge base, so it reports
only the slot's changes, and its counts can be lower than CI's.

A CI run without `fail-on` never fails. The stage still fails on `ERR` by
default, since a verify stage that can't fail checks nothing. Tell the person
when CI's check can't fail, and when a CI step builds the spec first (it runs
the server or a generator), say the spec in the repo may be stale. Report to
the person, without changing it, any other CI setup that looks weak, such as an
ignore file that grows or a label that skips the check. When the repo doesn't
run oasdiff in CI, start with the defaults on the spec the repo serves.
