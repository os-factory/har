# gosec Go security scan, authoring and adaptation guide

The `go-sast` stage runs [gosec](https://github.com/securego/gosec) on the Go
packages in the agent's work dir and fails when gosec reports an issue at or
above the severity and confidence thresholds. gosec type-checks each package
and looks for common security mistakes in Go code: hardcoded credentials
(G101), SQL or shell commands built from strings (G201, G204), weak crypto
and TLS settings (G401, G402), file permissions and path traversal (G3xx),
blocklisted imports such as `crypto/md5` (G5xx), and taint rules that follow
untrusted input (G7xx).

## Prerequisite

- **Go.** gosec loads and type-checks the packages with the `go` command. The
  stage uses the Go HAR found at launch (`GO_BIN` in the slot env), else `go`
  on PATH, and fails with an install hint when there is none. When `GO_BIN`
  is a path that no longer exists, the stage fails and asks for a new launch. Use the Go
  version the repo's CI uses, or newer. With the default `GOTOOLCHAIN=auto`,
  an older Go switches to the version `go.mod` asks for.
- **The module's dependencies.** `har env launch` runs `go mod download` in a
  Go repo when Go is installed. gosec also fetches a missing module while it
  loads the packages, when the module proxy is reachable. A package it still
  can't import fails the stage as an error naming the import (gosec reports it
  as `could not import <path> (invalid package name: "")`).
- **gosec.** `gosec` on PATH at `HARNESS_GOSEC_VERSION` (default 2.30.0), or
  `HARNESS_GOSEC_BIN` pointing at one. A gosec built with `go install` prints
  version `dev`, so the stage reads its module version with `go version -m`.
  Otherwise the stage downloads that release once from GitHub into
  `~/.cache/har/gosec/<version>` (under `$XDG_CACHE_HOME` when set) and checks
  it against the release's `checksums.txt`. A gosec at another version is
  left alone, and the stage logs why.

gosec itself sends nothing anywhere. Loading packages may download modules
from the Go module proxy, like `go build`.

## Running

```bash
./.har/stages/go-sast.sh <agent-id>
```

The stage runs gosec in the work dir on `HARNESS_GOSEC_PACKAGES` (default
`./...`, every package in the module). Test files, `vendor/` and `testdata/`
are left out, as gosec does by default.

Build constraints decide which files gosec scans, and they follow the OS Go
builds for. On a Mac, files such as `server_linux.go` or files marked
`//go:build linux` are left out, while a CI job on `ubuntu-latest` scans them.
Set `HARNESS_GOSEC_GOOS=linux` to scan what a Linux CI job scans. The stage
sets `GOOS` for gosec alone, so the rest of the slot keeps the host's.

A package gosec can't load or type-check fails the stage as an error, since
the scan is then incomplete. gosec exits 1 for these too. The usual causes are
a dependency that is not downloaded, or code CI generates before running gosec
(see below).

## Artifacts

Written to the **main repo root**, under `.har/artifacts/go-sast/`:

| Path | Content |
|---|---|
| `report.json` | gosec's JSON report (`Issues`, `Golang errors`, `Stats`) |
| `gosec.log` | gosec's log, for tool errors |

The stage prints a JSON summary to stdout with `status`, `outcome` (`passed`,
`failed` or `error`), the gosec and Go versions, every setting it ran with,
`files`, `lines`, `nosec` (issues suppressed in the code), `issues_count`,
`by_severity`, `by_rule`, `load_errors` and the first 50 findings, highest
severity first. Exit code 0 means pass. Exit code 1 means gosec found issues,
or an error such as a refused setting, a package gosec could not load or a
missing Go (`outcome: "error"` and an `error` message).

## Tuning what fails

- **Thresholds.** `HARNESS_GOSEC_SEVERITY` and `HARNESS_GOSEC_CONFIDENCE` take
  `low` (default, as in gosec), `medium` or `high`. gosec drops issues below
  either threshold from the report, and the rest fail the stage.
- **One line.** Add `// #nosec G401 -- reason` at the end of the line (name
  the rule, so a new finding on the same line still shows). gosec counts these
  in `nosec`. `//gosec:disable G401` works the same way.
- **Rules.** `HARNESS_GOSEC_INCLUDE=G101,G402` runs only those rules, and
  `HARNESS_GOSEC_EXCLUDE=G104,G115` runs all but those.
- **Folders and files.** `HARNESS_GOSEC_EXCLUDE_DIR="legacy internal/gen"`
  (one `-exclude-dir` each), `HARNESS_GOSEC_EXCLUDE_GENERATED=1` for files
  marked `// Code generated ... DO NOT EDIT.`, and `-exclude-rules` in
  `HARNESS_GOSEC_ARGS` for rules per path.
- **Config file.** gosec reads a JSON config only when it is passed with
  `-conf`. The stage passes `.gosec.json` from the repo root when there is one,
  or the file in `HARNESS_GOSEC_CONFIG` (`none` passes no config).
- **Report only.** `HARNESS_GOSEC_REPORT_ONLY=1` reports issues without failing
  the stage, for a repo whose CI does the same. Packages gosec can't load still
  fail it.

## Running it like the repo's CI

When the repo already runs gosec (a workflow step, the `securego/gosec`
action, a Makefile target or a script), its CI decides how this stage is set
up. This takes priority over any general instruction to make the stage pass.
Copy the CI setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| The packages after the options (`./...`, `./cmd/... ./internal/...`) | `HARNESS_GOSEC_PACKAGES="./cmd/... ./internal/..."` |
| `-include=G101,G402` | `HARNESS_GOSEC_INCLUDE=G101,G402` |
| `-exclude=G104,G115` | `HARNESS_GOSEC_EXCLUDE=G104,G115` |
| `-severity=medium`, `-confidence=high` | `HARNESS_GOSEC_SEVERITY=medium`, `HARNESS_GOSEC_CONFIDENCE=high` |
| No `-severity` or `-confidence` | Keep the defaults (`low`) |
| `-exclude-dir=a -exclude-dir=b` | `HARNESS_GOSEC_EXCLUDE_DIR="a b"` |
| `-exclude-generated` | `HARNESS_GOSEC_EXCLUDE_GENERATED=1` |
| `-tests` | `HARNESS_GOSEC_TESTS=1` |
| `-conf=ci/gosec.json` | `HARNESS_GOSEC_CONFIG=ci/gosec.json` |
| No `-conf`, with a `.gosec.json` in the repo | `HARNESS_GOSEC_CONFIG=none` |
| `-nosec` or `-nosec=true` (ignore `#nosec`) | `HARNESS_GOSEC_NOSEC=1` |
| The OS of the job (`runs-on: ubuntu-latest`), or `GOOS` set for the step | `HARNESS_GOSEC_GOOS=linux` (leave it unset when the host is that OS) |
| `-tags`, `-exclude-rules`, `-nosec-tag`, `-nosec-require-rules`, `-nosec-require-justification`, `-enable-audit` | `HARNESS_GOSEC_ARGS="-tags=integration -exclude-rules=cmd/.*:G204"` |
| A pinned gosec (`go install github.com/securego/gosec/v2/cmd/gosec@v2.29.0`, a release download) | `HARNESS_GOSEC_VERSION=2.29.0` |
| A step that can't fail (`-no-fail`, `\|\| true`, `continue-on-error: true`) | `HARNESS_GOSEC_REPORT_ONLY=1` |

The `securego/gosec` action passes its `args:` input to gosec, so copy those
options the same way. The action runs gosec from a container image pinned in
its `action.yml`, and that image is one release behind the tag
(`securego/gosec@v2.30.0` runs gosec 2.29.0). Read the version from the
comment next to `image:` in the `action.yml` at the ref the workflow uses.
`@master` runs the latest release.

These are not copied, and the stage refuses them in `HARNESS_GOSEC_ARGS`:

- the output options (`-fmt`, `-out`, `-stdout`, `-verbose`, `-quiet`,
  `-log`, `-no-fail`), since the stage writes its own report and decides the
  result from it;
- `-show-ignored` and `-track-suppressions`, which list suppressed issues in
  the report (with `-show-ignored`, gosec 2.30.0 exits 1 when an issue is
  suppressed by `#nosec`);
- the `-ai-*` options, which send code to an AI provider.

Code CI generates before gosec (`go generate`, `swag init`, protobuf or
`go:embed` assets) must be in the work dir too, or gosec can't load the
packages that use it. Put those commands in a `.har/hooks/pre-verify.sh` hook,
or run them once in the slot after launch.

Report to the person, without changing it, any CI setup that looks weak: a
step that can't fail, many rules excluded, whole folders of application code
excluded, a high threshold, or a config file CI points at that doesn't exist.
When the repo doesn't run gosec, keep the defaults.
