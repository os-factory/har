# golangci-lint, authoring and adaptation guide

The `go-lint` stage runs [golangci-lint](https://golangci-lint.run) in the
agent's work dir with the repo's own `.golangci.*` config and fails when it
reports an issue. golangci-lint runs many Go linters in one pass (`errcheck`,
`govet`, `staticcheck`, `unused`, `ineffassign` by default, plus whatever the
config enables) and formatters such as `gofmt` and `goimports` when the config
lists them.

## Prerequisite

- **Go.** golangci-lint loads and type-checks the packages with the `go`
  command. The stage uses the Go HAR found at launch (`GO_BIN` in the slot
  env), else `go` on PATH, and fails with an install hint when there is none.
  Use the Go version the repo's CI uses, or newer. golangci-lint refuses a
  module whose `go` line is newer than the Go it was built with (2.16.0 is
  built with Go 1.27).
- **The module's dependencies.** `har env launch` runs `go mod download` in a
  Go repo when Go is installed. A package that can't be loaded shows up as a
  `typecheck` issue and fails the stage.
- **golangci-lint v2.** `golangci-lint` on PATH at
  `HARNESS_GOLANGCI_LINT_VERSION` (default 2.16.0), or
  `HARNESS_GOLANGCI_LINT_BIN` pointing at one. Otherwise the stage downloads
  that release once from GitHub into `~/.cache/har/golangci-lint/<version>`
  (under `$XDG_CACHE_HOME` when set) and checks it against the release's
  `checksums.txt`. A golangci-lint at another version is left alone, and the
  stage logs why. golangci-lint v1 is not supported: a config without
  `version: "2"` fails the stage with golangci-lint's own message, and
  `golangci-lint migrate` converts it.

golangci-lint itself sends nothing anywhere. Loading packages may download
modules from the Go module proxy, like `go build`.

## Running

```bash
./.har/stages/go-lint.sh <agent-id>
```

The stage runs `golangci-lint run` once in each folder of
`HARNESS_GOLANGCI_LINT_DIRS` (default `.`, the repo root). golangci-lint lints
`./...` from there and stops at nested modules (a folder with its own
`go.mod`), so a repo with several modules lists each one. It finds the config
the way golangci-lint does, from that folder upward, unless
`HARNESS_GOLANGCI_LINT_CONFIG` names one.

golangci-lint never rewrites files here, and `--fix` is refused.

## Artifacts

Written to the slot's work dir, under `.har/artifacts/go-lint/`:

| Path | Content |
|---|---|
| `report.json` | The stage result with every issue |
| `report-<n>.json` | golangci-lint's own JSON report for the n-th folder |
| `golangci-lint.log` | Each command and golangci-lint's text output |

The stage prints a JSON summary to stdout with `status`, `outcome` (`passed`,
`failed` or `error`), a one-line `reason`, the golangci-lint and Go versions,
each folder with the config it used and its exit code, the issue scope and
compare branch, the enabled `linters`, `issues_count`, `by_linter` and the
first 50 findings. Exit code 0 means pass. Exit code 1 means golangci-lint
reported issues, or an error such as a refused setting, a config it can't
load, no Go files in a folder or a missing Go (`outcome: "error"` and an
`error` message).

A `typecheck` issue means a package doesn't compile or imports something that
isn't there. golangci-lint skips the other linters on that package, so fix the
build first.

## Tuning what fails

- **One line.** Add `//nolint:errcheck // reason` at the end of the line.
  Name the linter, so a new issue from another linter on the same line still
  shows.
- **Linters and rules.** Change the config (`linters.enable`,
  `linters.disable`, `linters.settings`, `linters.exclusions.rules`). The stage
  reads the same config CI does, so the two stay in step.
- **New issues only.** `HARNESS_GOLANGCI_LINT_ISSUES=new` reports only issues
  on lines changed since the slot branched off the base branch (the first of
  `origin/HEAD`, `origin/main`, `origin/master`, `main`, `master` that exists),
  uncommitted and untracked changes included. It runs golangci-lint with
  `--new-from-merge-base`.

## Running it like the repo's CI

When the repo already runs golangci-lint (the `golangci/golangci-lint-action`
step, a Makefile target, a script or a pre-commit hook), its CI decides how
this stage is set up. This takes priority over any general instruction to make
the stage pass. Copy the CI setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| `version: v2.15.0` on the action, or a pinned install (`go install .../golangci-lint/v2/cmd/golangci-lint@v2.15.0`, the install script with `v2.15.0`, a `.tool-versions` or `mise` entry) | `HARNESS_GOLANGCI_LINT_VERSION=2.15.0` |
| `version: v2.3` on the action (a minor version) | The newest `2.3.x` release, such as `HARNESS_GOLANGCI_LINT_VERSION=2.3.1` |
| `version-file: .golangci-lint-version` (or `.tool-versions`) on the action | The version in that file |
| `version: latest`, or no version | Keep the default, the newest release when this plugin was written |
| `working-directory: backend` on the action, `cd backend && golangci-lint run`, or one job per module | `HARNESS_GOLANGCI_LINT_DIRS="backend"` (space-separated for several: `". tools"`) |
| `--config=.github/.golangci.yml` or `-c ci/lint.yml` in `args:` or the command | `HARNESS_GOLANGCI_LINT_CONFIG=.github/.golangci.yml` (relative to the repo root) |
| `--no-config` | `HARNESS_GOLANGCI_LINT_CONFIG=none` |
| `only-new-issues: true` on the action, `--new-from-merge-base`, `--new-from-rev`, `--new` | `HARNESS_GOLANGCI_LINT_ISSUES=new` |
| `new-from-rev` or `new-from-merge-base` under `issues:` in the config | Nothing, golangci-lint reads it from the config |
| Other options in `args:` or the command (`--timeout=10m`, `--build-tags=integration`, `--enable-only=errcheck`, package patterns such as `./cmd/...`) | `HARNESS_GOLANGCI_LINT_ARGS="--timeout=10m --build-tags=integration"` |

`golangci/golangci-lint-action` v7 and newer runs golangci-lint v2. v6 and
older runs v1, which the stage does not support. Report it to the person.
`only-new-issues` on the action compares with the pull request's base, and
the stage compares with the branch the slot started from, which is the same
base for a branch cut from the default branch.

These are not copied, and the stage refuses them in
`HARNESS_GOLANGCI_LINT_ARGS`: the output options (`--output.*`,
`--path-mode`, `--path-prefix`, `--issues-exit-code`, `--color`), since the
stage writes its own report and decides the result from it; `--fix`, since a
stage never rewrites files; and the config and new-issues flags, which have
their own settings.

Build constraints decide which files golangci-lint lints, and they follow the
OS Go builds for. On a Mac, files such as `server_linux.go` or files marked
`//go:build linux` are left out, while a CI job on `ubuntu-latest` lints them.

Code CI generates before linting (`go generate`, protobuf, mocks, `go:embed`
assets) must be in the work dir too, or golangci-lint reports `typecheck`
issues for the packages that use it. Put those commands in a
`.har/hooks/pre-verify.sh` hook, or run them once in the slot after launch.

Report to the person, without changing it, any CI setup that looks weak: a
step that can't fail (`continue-on-error: true`, `|| true`,
`--issues-exit-code=0`), many linters disabled, whole folders of application
code excluded, or a config file CI points at that doesn't exist. When the repo
doesn't run golangci-lint in CI, keep the defaults.
