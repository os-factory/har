# buf protobuf check: authoring & adaptation guide

The `proto-check` stage runs [buf](https://github.com/bufbuild/buf) on the
protobuf files in the agent's work dir, and fails when buf would fail the repo's
CI. It runs up to three checks, the same three `bufbuild/buf-action` runs by
default.

- **`breaking`** compares the slot's `.proto` files with the point where the
  slot's branch left the base branch, and fails on a change that would break
  existing clients, such as a deleted field, a renamed RPC or a changed type.
  The rules come from the `breaking:` section of `buf.yaml`.
- **`lint`** checks style and naming with the rules in the `lint:` section of
  `buf.yaml`.
- **`format`** fails when a file differs from `buf format`'s layout.

## Prerequisite

The stage needs the buf release `HARNESS_BUF_VERSION` names (default 1.76.0).
It looks for it in this order.

- **`HARNESS_BUF_BIN`**, or **`buf` on PATH**, used only when it reports that
  version. The stage logs why it skips one at another version.
- **The release download.** The stage downloads the release file for this
  machine from GitHub once into `~/.cache/har/buf/<version>` (under
  `$XDG_CACHE_HOME` when that is set), about 50 MB. It checks the file against
  the SHA-256 the release's `sha256.txt` lists for it, or against `HARNESS_BUF_SHA256` when the
  repo pins one, and refuses a file that doesn't match. A cached copy is checked
  again whenever `HARNESS_BUF_SHA256` is set. Delete the folder to download
  again.

buf downloads the dependencies `buf.lock` lists from the Buf Schema Registry
into its own cache, as in CI. It sends nothing else.

## The comparison for `breaking`

CI compares with the base branch, through a git URL such as
`https://github.com/org/repo.git#branch=main`. The stage compares with the
commit where the slot's branch left the base branch (`git merge-base HEAD
<base>`), exported from the repo's own git history with `git archive` into a
temporary one-commit repo. So everything the slot changed is checked, committed or not,
and nothing is fetched (a partial clone fetches the files it lacks, as git does
for any checkout).

The base branch is `HARNESS_BUF_AGAINST` when set (such as `origin/main` or
`origin/release-2`), otherwise the remote's default branch, `origin/main`,
`origin/master`, `main` or `master`, the first that exists. A folder in
`HARNESS_BUF_INPUT` is compared with the same folder at the base
(`subdir=` in the CI URL). A folder that doesn't exist at the base, or has no
`.proto` files there, is new, so it passes `breaking` with a note.

## Running

```bash
./.har/stages/proto-check.sh <agent-id>
```

The stage runs each check in `HARNESS_BUF_CHECKS` (default
`lint format breaking`) from the work dir on `HARNESS_BUF_INPUT` (default `.`),
with the options in `HARNESS_BUF_ARGS`.

| buf exit | Meaning | Stage |
|---|---|---|
| 0 | Clean | pass |
| 100 | Breaking changes, lint findings, or files `buf format` would change | fail |
| 1 | An error: a bad `buf.yaml`, a file that doesn't compile, a dependency that can't be fetched | error |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/proto-check/report.json` | The base used and each check's result and findings |
| `.har/artifacts/proto-check/format.diff` | What `buf format` would change, when it would |
| `.har/artifacts/proto-check/buf.log` | Each command, its exit code and buf's output |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `input`, the
`checks` and each one's result, the base (`against`: branch and commit),
`breaking_count`, `lint_count`, `unformatted_count`, `reason`, and the first 50
breaking changes and lint findings with file, line, rule and message. Exit code
0 means pass and 1 means fail or error (`status: "error"` and an `error`
message in the JSON).

## Tuning what fails

- **Rules.** The `lint:` and `breaking:` sections of `buf.yaml` pick the rules
  (`use`, `except`, `ignore`, `ignore_only`), as in CI.
- **Files.** `--path` and `--exclude-path` in `HARNESS_BUF_ARGS` limit every
  check to some files.
- **Checks.** Leave a check out of `HARNESS_BUF_CHECKS` when CI doesn't run it.
- **An intended breaking change.** Some repos let a pull request label skip
  `breaking` in CI. The stage has no label, so tell the person the change is
  breaking and why it is needed.

## Running it like the repo's CI

When the repo already runs buf (a workflow step, `bufbuild/buf-action`, a
Makefile target CI calls), its CI decides how this stage is set up. This takes
priority over any general instruction to make the stage pass. Copy the CI setup
into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `bufbuild/buf-action` `input:`, or the folder after `buf lint` / `buf breaking` | `HARNESS_BUF_INPUT=proto` |
| `bufbuild/buf-action` `lint:`, `format:` and `breaking:` (all on by default), or the `buf` commands a step runs | `HARNESS_BUF_CHECKS="lint breaking"` |
| `breaking_against:` or `--against` naming a branch (`#branch=main`, `#branch=v2`) | `HARNESS_BUF_AGAINST=origin/v2` when it isn't the default branch |
| `--path`, `--exclude-path`, `--config` on the commands | `HARNESS_BUF_ARGS="--path protoc-gen-openapiv2"` |
| `bufbuild/buf-action` or `buf-setup-action` `version:`, or a pinned download | `HARNESS_BUF_VERSION=1.72.0` |
| A SHA-256 CI checks the download against | `HARNESS_BUF_SHA256=<that checksum for this machine's file>` |

The options for output and comparison (`--error-format`, `--against`,
`--against-registry`, `--diff`, `--exit-code`, `--write`) are refused in
`HARNESS_BUF_ARGS`, since the stage sets those. When CI runs `buf lint` with one
`--config` and `buf breaking` with another, copy the breaking one and tell the
person about the other. CI that compares with `HEAD~1` of the default branch
(after a merge) runs here against the merge base, which is what a pull request
compares with.

`buf push`, `buf generate` and other publishing or code generation steps are
not checks, so leave them out. Report to the person, without changing it, any CI
setup that looks weak, such as `breaking` turned off, a label that skips it, or
a lint `except` list that grows. When the repo doesn't run buf in CI, start with
the defaults on the folder that holds `buf.yaml`.
