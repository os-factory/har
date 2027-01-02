# Diff coverage: authoring & adaptation guide

The `diff-coverage` stage measures how much of the code the agent's change adds
or edits is covered by tests, and fails when that share is below the repo's
target. This is the check Codecov runs on a pull request as its patch status.
The stage runs it in the agent's work dir before the change is pushed, with
[diff-cover](https://github.com/Bachmann1234/diff_cover).

1. The stage runs the repo's tests with coverage, the command CI runs before it
   uploads coverage.
2. It collects the coverage reports that run wrote.
3. diff-cover compares the work dir with the base branch (committed, staged,
   unstaged and new files) and reports the changed lines each report measures,
   with the ones no test runs.
4. The stage compares that coverage with the target.

## Prerequisite

diff-cover on PATH, plus whatever the repo's tests need.

```bash
pipx install diff-cover      # or: uv tool install diff-cover
```

Without diff-cover on PATH, the stage runs a pinned version with `uvx` or
`pipx run` (12.1.3, or `HARNESS_DIFF_COVER_VERSION`). A set
`HARNESS_DIFF_COVER_VERSION` uses that pinned run even when diff-cover is on
PATH, so every machine gets the same version. The JSON names the command and
version as `diff_cover` and `diff_cover_version`.

## Running

```bash
./.har/stages/diff-coverage.sh <agent-id>
```

| Repo | Default coverage command |
|---|---|
| `package.json` with a `test:coverage`, `coverage`, `test:cov` or `test-coverage` script | `npm run <that script>` |
| `go.mod` | `go test -coverprofile=coverage.out ./...` |
| Python with pytest-cov installed | `python3 -m pytest --cov --cov-report=xml` |

`HARNESS_DIFF_COVER_COMMAND` replaces it, and any other repo needs it set.

After the command, the stage reads every coverage report the run wrote (files
older than the run never count). It finds these by name and content.

| Format | Usual file |
|---|---|
| LCOV | `lcov.info`, `coverage/lcov.info`, `*.lcov` |
| Cobertura XML | `coverage.xml`, `cobertura-coverage.xml` |
| Clover XML | `clover.xml`, `coverage/clover.xml` |
| JaCoCo XML | `jacoco.xml` |
| Go cover profile | `coverage.out`, `cover.out`, `coverage.txt`, `*.coverprofile` |

Copy any step CI runs before the tests into the command too, such as a
monorepo build that workspace packages import from.

The stage converts Go cover profiles to LCOV with repo paths, using each
`go.mod` in the repo to map import paths to folders. Set
`HARNESS_DIFF_COVER_REPORTS` to a space-separated list of report paths when the
reports have other names, or when the run writes reports the check should skip.

## The target

| Source | Used when |
|---|---|
| `HARNESS_DIFF_COVER_TARGET` (a percentage such as `80`, or `auto`) | set |
| `coverage.status.patch` in the repo's Codecov config | the repo has one |
| `auto`, Codecov's default | neither |

The stage reads `codecov.yml`, `.codecov.yml`, `codecov.yaml` or
`.codecov.yaml` at the top of the repo, in `dev/` or in `.github/`, the places
Codecov reads. From the patch status it takes `target`, `threshold` and
`informational`. When the config defines several patch statuses it uses
`default`, or the first one, and names it in the JSON as `codecov_status`. A
config with no `coverage.status.patch` can set the target in
`flag_management.default_rules.statuses`, as an entry with `type: patch`, and
the stage reads that too.

- **A number.** Diff coverage must reach the target less the threshold.
- **`auto`.** Codecov compares with the base commit's coverage. The stage uses
  the overall line coverage of this run's reports as a stand-in, which also
  counts the change. The JSON shows it as `project_coverage`.
- **`informational: true` or `patch: off`.** The stage still measures and
  reports, and passes. The reason says the repo's check would not block.
  Setting `HARNESS_DIFF_COVER_TARGET` makes it block.

The paths in the config's top-level `ignore:` list go to diff-cover as
`--exclude` patterns. A folder name also excludes everything in it.

## The base branch

The stage compares with `origin/HEAD`, else the first of `origin/main`,
`origin/master`, `main` and `master` that exists. diff-cover diffs from the
point where the work dir's branch left it, so a base branch that moved on adds
nothing. Set `HARNESS_DIFF_COVER_COMPARE_BRANCH` when pull requests merge into
another branch.

| Result | Stage |
|---|---|
| Diff coverage below the target, and the check blocks | fail, with the coverage, the target and where it came from, and the first files with their uncovered lines |
| Diff coverage at or above the target | pass |
| No changed line is measured by the reports (docs, config, files the tests never load) | pass |
| Below the target, and the repo's patch check is informational or off | pass, with the reason |
| The coverage command fails (a failing test) or is missing | error, with the end of its log |
| The command wrote no coverage report | error |
| diff-cover is missing, or the base branch does not exist | error |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/diff-coverage/report.json` | The command, target, base branch, reports, diff coverage and every changed file with its uncovered lines |
| `.har/artifacts/diff-coverage/diff-cover.json` | diff-cover's own JSON report |
| `.har/artifacts/diff-coverage/coverage.log` | The coverage command and its output |
| `.har/artifacts/diff-coverage/diff-cover.log` | The diff-cover command and its output |
| `.har/artifacts/diff-coverage/*.lcov` | Go cover profiles converted to LCOV |

The stage prints a JSON summary to stdout with `status`, `reason`,
`diff_coverage`, `changed_lines_measured`, `changed_lines_missing`, `target`,
`threshold`, `effective_target`, `target_from`, `project_coverage` (for
`auto`), `blocking`, `compare_branch`, `command`, `command_from`, `reports`,
`excluded` and the first 20 `files` with their `missing_lines`. Exit code 0
means pass and 1 means fail or error (`status: "error"` and an `error` message
in the JSON).

## How it differs from Codecov

- Codecov combines every upload for the commit (unit, integration, each OS and
  language). The stage sees only the reports this command writes, so lines that
  only another CI job covers count as uncovered. Point the command at the job
  that covers the changed code, or run several test commands in it.
- diff-cover runs with `--branch-coverage`, so a line with a branch the tests
  never take counts as uncovered, as Codecov counts partial lines.
- Codecov's `flags`, `paths` and `carryforward` settings are not applied.

## Tuning what fails

- **Missing tests.** The report lists each changed file with its uncovered
  lines. Adding tests for them is the agent's work.
- **An intended gap.** Generated code, a thin wrapper, code only an
  integration job runs. Tell the person which lines stay uncovered and why.
  Lowering the target or adding to `ignore:` is their decision.

## Running it like the repo's CI

When the repo uploads coverage in CI (`codecov/codecov-action`, the Codecov
CLI, a Coveralls step), its CI decides how this stage is set up. This takes
priority over any general instruction to make the stage pass. Copy the test
command of the job that uploads coverage into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `npm run test -- --coverage` before `codecov/codecov-action` | `HARNESS_DIFF_COVER_COMMAND="npm run test -- --coverage"` |
| `go test -race -coverprofile=coverage.txt -covermode=atomic ./...` | `HARNESS_DIFF_COVER_COMMAND="go test -race -coverprofile=coverage.txt -covermode=atomic ./..."` |
| `pytest --cov=src --cov-report=xml` | `HARNESS_DIFF_COVER_COMMAND="python3 -m pytest --cov=src --cov-report=xml"` |
| A setup step that builds the workspace (`pnpm run build`) before `pnpm test:coverage` | `HARNESS_DIFF_COVER_COMMAND="pnpm run build && pnpm test:coverage"` |
| `files: ./coverage/lcov.info,./api/coverage.xml` on the upload step | `HARNESS_DIFF_COVER_REPORTS="coverage/lcov.info api/coverage.xml"` |
| Coveralls, or Codecov with no patch target, and a team rule such as 90% on new code | `HARNESS_DIFF_COVER_TARGET=90` |

Report to the person, without changing it, any CI setup that looks weak, such
as a patch target of 0%, a patch check marked informational on a repo that
expects new code to be tested, or an upload step with `fail_ci_if_error: false`
that hides missing reports.
