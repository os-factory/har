# pre-commit: authoring & adaptation guide

The `pre-commit-hooks` stage runs the hooks in the repo's
`.pre-commit-config.yaml` in the agent's work dir, the way the repo's CI runs
them, and fails when a hook fails or rewrites a file.

[pre-commit](https://pre-commit.com) is a tool that runs a list of checks
(formatters, linters, spelling, secret scans) from that config file. Its name
comes from the git hook it was built for, but this stage runs no git hook: it
calls `pre-commit run` directly, as CI does.

1. The stage runs `pre-commit run --all-files`, which checks every file git
   tracks.
2. When the agent has new files it has not committed, it runs the hooks again
   on those files with `--files`, since `--all-files` leaves them out.
3. It reads each hook's result and reports every failing hook with its id,
   exit code and output.

## Prerequisite

pre-commit on PATH, plus the tools the repo's `language: system` hooks call.

```bash
pipx install pre-commit      # or: uv tool install pre-commit
```

Without pre-commit on PATH, the stage runs a pinned version with `uvx` or
`pipx run` (4.7.0, or `HARNESS_PRE_COMMIT_VERSION`). A set
`HARNESS_PRE_COMMIT_VERSION` uses that pinned run even when pre-commit is on
PATH, so every machine gets the same version. The JSON names the command and
version as `pre_commit` and `pre_commit_version`.

pre-commit installs each hook repo's environment into `~/.cache/pre-commit` on
first use, which needs the network once and can take a few minutes. Later runs
reuse it.

pre-commit builds a Python hook's environment with the Python that runs
pre-commit, unless the config sets `default_language_version`. An old hook
`rev:` can fail on a newer Python than CI uses (black 23 fails on Python 3.14
with `module 'ast' has no attribute 'Str'`). Install pre-commit on CI's Python
version then, such as `uv tool install --python 3.11 pre-commit`.

## Running

```bash
./.har/stages/pre-commit-hooks.sh <agent-id>
```

| Setting | Effect |
|---|---|
| `HARNESS_PRE_COMMIT_CONFIG` | The config to run, a path in the repo (default `.pre-commit-config.yaml`) |
| `HARNESS_PRE_COMMIT_FILES` | `all` (default) runs on every file, as CI does; `changed` runs only on the files that differ from the base branch, plus new ones |
| `HARNESS_PRE_COMMIT_SKIP` | Comma-separated hook ids to skip, passed to pre-commit as `SKIP` |
| `HARNESS_PRE_COMMIT_ARGS` | More `pre-commit run` arguments, such as one hook id or `--hook-stage manual` |
| `HARNESS_PRE_COMMIT_VERSION` | The pinned pre-commit version for the uvx or pipx run |

Use `changed` when the base branch already fails the repo's hooks, for
example when CI runs them with `continue-on-error`. On `all`, the agent would
have to fix every old failure first. `changed` compares with `origin/HEAD`,
else `origin/main`, `origin/master`, `main` or `master`, and records the one it
used as `compare_branch`.

`HARNESS_PRE_COMMIT_ARGS` cannot set `--all-files`, `--files`, `--from-ref`,
`--to-ref`, `--config` or `--color`, since the stage sets those itself.

## Results

| Result | When |
|---|---|
| `pass` | Every hook that had files to check passed, or every hook was skipped |
| `fail` | A hook failed or rewrote a file: the reason names each one with its first output line, and the files the hooks changed |
| `error` | No config, a config pre-commit cannot read, a hook environment that cannot install, or no pre-commit |

A hook that rewrites files (a formatter, a whitespace fixer) fails the stage,
as it fails CI. The rewrites stay in the work dir and are listed as
`files_changed_by_hooks`. Review them, keep them, and run the stage again.

## Artifacts

- `.har/artifacts/pre-commit-hooks/report.json`: every hook with its result,
  each failing hook's `id`, `exit_code`, `modified_files` and `output` (its
  first 40 lines), the lines that name a file this change touched as
  `lines_about_changed_files`, the files the hooks rewrote and the counts
- `.har/artifacts/pre-commit-hooks/pre-commit.log`: pre-commit's full output

## Running it like the repo's CI

Read the CI job that runs pre-commit (`.github/workflows/*.yml`, often
`pre-commit/action` or a `pre-commit run` step) and copy what it changes.

| CI does | Set in `.har/harness.env` |
|---|---|
| `pre-commit run --all-files` | nothing, this is the default |
| The pre-commit step has `continue-on-error: true`, or main fails the hooks | `HARNESS_PRE_COMMIT_FILES="changed"`, and say so to the person |
| `pre-commit run --all-files --hook-stage manual` | `HARNESS_PRE_COMMIT_ARGS="--hook-stage manual"` |
| `pre-commit run ruff --all-files` (one hook) | `HARNESS_PRE_COMMIT_ARGS="ruff"` |
| `SKIP: mypy,pylint` in the job's env | `HARNESS_PRE_COMMIT_SKIP="mypy,pylint"` |
| `-c ci/pre-commit.yaml` | `HARNESS_PRE_COMMIT_CONFIG="ci/pre-commit.yaml"` |
| `pre-commit/action` with `extra_args: --hook-stage manual` | `HARNESS_PRE_COMMIT_ARGS="--hook-stage manual"` |

pre-commit.ci (the hosted service) reads a `ci:` block in the config. Its
`skip:` list names hooks the service does not run, usually because they need
the network or a tool the service lacks. The stage runs them, since the agent's
machine usually has what they need. Add them to `HARNESS_PRE_COMMIT_SKIP` when
they cannot run there either, and say so to the person.

Set up the tools the repo's `language: system` and `language: docker` hooks
need before the first run. A hook that cannot find its tool fails with
`Executable ... not found` in its output.

Report weak CI setups to the person: a pre-commit step that cannot fail the
build, a base branch that fails its own hooks, a config that CI never runs, hooks
skipped in CI that catch real problems, or a `rev:` pinned to a branch instead
of a tag.
