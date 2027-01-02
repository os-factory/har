---
title: "diff-cover"
description: "Coverage of the lines a change adds or edits (Codecov's patch check), measured by diff-cover against the target in the repo's codecov.yml"
---

```bash
har env add-plugin diff-cover
```

This adds a `diff-coverage` test stage that runs the check Codecov runs on a
pull request as its patch status, in the agent's work dir before the change is
pushed. The stage runs the repo's tests with coverage, then
[diff-cover](https://github.com/Bachmann1234/diff_cover) compares the work dir
with the base branch and reports the changed lines no test runs. The stage
fails when their coverage is below the target, and names each file with its
uncovered lines.

The target comes from `HARNESS_DIFF_COVER_TARGET`, else from
`coverage.status.patch` in the repo's `codecov.yml` (its `target`, `threshold`
and `informational`) or its `flag_management` patch status, else Codecov's
default `auto`. For `auto` the stage uses
the overall line coverage of the run as a stand-in for the base commit's. A
patch check that the config marks informational or turns off is reported and
passes. Paths in the config's `ignore:` list are left out.

The coverage command is the package.json script `test:coverage` or `coverage`,
`go test -coverprofile=coverage.out ./...` for Go, or `pytest --cov
--cov-report=xml` when pytest-cov is installed. `HARNESS_DIFF_COVER_COMMAND`
replaces it with the command CI runs before it uploads coverage. The stage reads
the LCOV, Cobertura, Clover, JaCoCo and Go cover profile reports that run
writes, or the paths in `HARNESS_DIFF_COVER_REPORTS`. It compares with
`origin/HEAD` or `main`, and `HARNESS_DIFF_COVER_COMPARE_BRANCH` names another
base branch. It joins the `verify` line at `full`.

`har onboard` adds the plugin to repos with a Codecov config that keeps the
patch check on. Install diff-cover with `pipx install diff-cover` or `uv tool
install diff-cover`. Without it the stage runs a pinned diff-cover with `uvx` or
`pipx run`, and `HARNESS_DIFF_COVER_VERSION` sets the version. Reports land in `.har/artifacts/diff-coverage/`. See
`.har/stages/DIFF-COVER.md` after install.
