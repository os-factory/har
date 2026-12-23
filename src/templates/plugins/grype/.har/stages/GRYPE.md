# Grype dependency scan: authoring & adaptation guide

The `grype-scan` stage runs [Grype](https://github.com/anchore/grype) on the
agent's work dir and fails when a known vulnerability reaches the failure
threshold. Grype finds packages in lockfiles and manifests (`package-lock.json`,
`yarn.lock`, `pnpm-lock.yaml`, `requirements.txt`, `poetry.lock`, `go.sum`,
`Cargo.lock`, `Gemfile.lock`, `pom.xml`, `composer.lock`, ...) and in installed
packages (`node_modules`, Python site-packages, jars), and matches them against
its vulnerability database (GitHub advisories, NVD, OS vendors).

## Prerequisite

Either of these:

- **`grype` on PATH at the version set.** `brew install grype`, or a binary from
  [the releases page](https://github.com/anchore/grype/releases). To use a pinned
  binary that is not on PATH, set `HARNESS_GRYPE_BIN` in `.har/harness.env` to its path.
- **Docker running.** Otherwise the stage runs the official `anchore/grype` image
  at the version set (about 120 MB, pulled from Docker Hub on first use) as your
  user, with the work dir mounted read-only, limited to `HARNESS_GRYPE_MEMORY_MB`
  megabytes of memory (default 2048) and 2 CPUs. Running out of memory fails the
  stage and names the setting.

The version is `HARNESS_GRYPE_VERSION` (default `0.122.1`, the release
`anchore/scan-action` v7.4.3 installs; the floating `@v7` tag still points at
v7.4.0, which installs `0.110.0`). The stage uses an installed `grype` only
at that version. Otherwise it runs the image at the version set, and fails fast
with install hints when Docker is not running.

## The vulnerability database

Grype needs its vulnerability database. The stage keeps it in
`~/.cache/har/grype` (set `HARNESS_GRYPE_CACHE_DIR` to move it), shared by every
slot and repo on the machine, so Grype writes nothing else to your home folder.

- **First run.** Grype downloads the database (about 240 MB, about 4 GB once
  unpacked). Expect a few minutes.
- **Later runs.** Grype checks for a newer build at most every 2 hours and
  downloads it when one is published (daily). Other runs reuse the cache and take
  seconds.
- **Offline.** Set `GRYPE_DB_AUTO_UPDATE=false` in `.har/harness.env` to skip the
  check and use the cached database. Grype refuses a database older than 5 days
  unless you also set `GRYPE_DB_VALIDATE_AGE=false`.

The stage result records the database build date and age (`db.built`,
`db.age_hours`), so evidence shows how fresh the data behind a pass was. Every
`GRYPE_*` variable you set reaches Grype in both runner modes.

## Running

```bash
./.har/stages/grype-scan.sh <agent-id>
```

The stage scans the whole work dir (`grype dir:.`), new files and gitignored
folders such as `node_modules` included. HAR's own `.har/` folder (where a slot
keeps its Python venv) is skipped, along with the `exclude` list of the repo's
Grype config. A repo with no packages passes with `matches_count: 0`. Grype
sends only database update requests; your code and package list stay on the
machine.

- **Folder.** `HARNESS_GRYPE_PATH` scans one folder of the repo instead
  (`services/api`), as the `path:` input of `anchore/scan-action` does.
- **Options.** `HARNESS_GRYPE_ARGS` passes Grype options such as
  `--only-fixed`, `--by-cve`, `--add-cpes-if-none`, `--exclude ./vendor`,
  `--vex vex.json` or `-c ci/grype.yaml` (which replaces the `.grype.yaml`
  lookup, as in Grype). It is split on spaces. The options for the output, the
  threshold and what to scan are refused there, since the stage sets those.
- **Go modules.** With the Go toolchain on PATH, Grype also checks the Go
  modules the code imports that `go.mod` does not list (it runs the Go tools,
  which can download modules). GitHub's Ubuntu runners have Go installed. The
  Docker image has no Go, so it reads `go.mod` alone and can find fewer Go
  findings than such a CI. When a repo with a `go.mod` is scanned that way, the
  stage stops with an error, because it could pass where CI fails. To match that
  CI, install Go and `grype` at the CI's version (`brew install go grype`) so
  the stage runs grype on this machine. To accept the `go.mod`-only scan, set
  `HARNESS_GRYPE_GO_MOD_ONLY=1` after telling the person; the summary's
  `go_modules` then reads `go.mod only` and its `note` says what is not checked.

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/grype-scan/report.json` | Grype's full JSON report (matches, ignored matches, database status) |
| `.har/artifacts/grype-scan/grype.log` | Grype's stderr, for tool errors |

The stage prints a JSON summary to stdout: `status`, `grype_version`,
`severity`, `path`, `args`, `db`, a `note`, `matches_count`, `failing_count`, `ignored_count`, `by_severity`, the first 50
findings (worst first, with the fixed version when there is one) and the
accepted ones under `ignored`. Exit code 0 = pass, 1 = findings at or above the
threshold, or a tool error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Threshold.** `HARNESS_GRYPE_SEVERITY` in `.har/harness.env`: `negligible`,
  `low`, `medium`, `high` (default) or `critical`. Findings below it stay in the
  report and do not fail the stage. Grype's own `fail-on-severity` setting is
  ignored; this one decides.
- **Accept a known finding.** Add an ignore rule with a reason to `.grype.yaml`
  at the repo root. Grype reads the work dir's copy, so the rule is reviewed with
  the change that adds it:

  ```yaml
  ignore:
    - vulnerability: GHSA-8q59-q68h-6hv4
      reason: only loads trusted config files
    - vulnerability: CVE-2024-35195
      include-aliases: true
      reason: we never send requests through a proxy
      package:
        name: requests
  ```

  Grype names a finding by its advisory ID (`GHSA-...` for most language
  packages); a rule with a CVE ID needs `include-aliases: true` to match it.

  Rules can also match on `fix-state` (for example `wont-fix`), package `type`
  or `location`. Accepted findings are listed under `ignored` in the result.
- **Only fixable findings.** `only-fixed: true` in `.grype.yaml` drops findings
  that have no fixed version yet.
- **Skip paths.** `exclude: ['./docs/**', './**/testdata/**']` in `.grype.yaml`.
- **Report only.** `HARNESS_GRYPE_REPORT_ONLY=1` passes the stage with the
  findings in the report and a `note` that counts them, for a CI that never
  fails on Grype.

On your own machine Grype also reads `~/.grype.yaml` and
`~/.config/grype/config.yaml` when it runs from PATH. Keep project rules in the
repo's `.grype.yaml`.

## Running it like the repo's CI

When the repo already runs Grype (`anchore/scan-action` with `path:`, or
`grype dir:...` in a workflow step or a Makefile), its CI decides how this stage
is set up. This takes priority over any general instruction to make the stage
pass. Copy the CI setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| The release CI runs (the `Installing grype v0.110.0` line of a CI log, the action's `grype-version:`, or `GrypeVersion.js` at the action ref CI uses) | `HARNESS_GRYPE_VERSION=0.110.0` |
| The action's `severity-cutoff:`, or `--fail-on` / `fail-on-severity` in Grype's config | `HARNESS_GRYPE_SEVERITY=high` |
| `anchore/scan-action` without `severity-cutoff:` (it fails at `medium`) | `HARNESS_GRYPE_SEVERITY=medium` |
| The action's `path:`, or the folder after `dir:` | `HARNESS_GRYPE_PATH=services/api` |
| `only-fixed: true`, `by-cve: true`, `add-cpes-if-none: true`, `vex:`, `config:` (or the same Grype options) | `HARNESS_GRYPE_ARGS="--only-fixed --by-cve"` |
| `fail-build: false`, `continue-on-error`, `\|\| true`, or `grype` without `--fail-on` (it always exits 0) | `HARNESS_GRYPE_REPORT_ONLY=1` |
| The scan runs right after checkout, before any install or build step | `HARNESS_GRYPE_ARGS="--exclude ./node_modules"` for each folder the slot installs or builds and CI's scan never sees |
| The scan runs after an install or build step (`npm ci`, `go build`, goreleaser) | `HARNESS_GRYPE_PATH` set to what CI scans. Tell the person HAR's result can differ, since the slot may not have the files that step makes |
| `syft dir:.` (or `anchore/sbom-action` on the repo) and then `grype sbom:` on that file | `HARNESS_GRYPE_PATH` set to the folder syft scans, and the Grype version and options as above. Grype reads the folder with the syft release it bundles (`github.com/anchore/syft` in Grype's `go.mod` at that release; Grype 0.110.0 bundles syft 1.42.3). When CI's syft is a different release, tell the person the package list can differ |

A tag such as `anchore/scan-action@v7` points at one release of the action,
which installs one Grype release; read the version in a recent CI log when in
doubt. Container image scans (`image:` in the action, `grype <image>`) stay in
CI, since this stage scans the repo's files. So do SBOM scans of a build output
or an image (syft run on `dist/`, a binary or an image) and SBOMs made by other
tools.

Grype downloads its vulnerability database. With Go on PATH, the Go tools can
also download the modules the code imports from the Go module proxy (377 MB on
cloudfoundry/cli). The repo's files and package list stay on the machine, so
setup needs no question about the network.

Report to the person, without changing it, any CI setup that looks weak, such
as a step that can't fail, a high threshold on a repo with many medium
findings, or excludes that cover code the product ships. When the repo doesn't
run Grype, keep the defaults.

## Grype or Trivy

Both find known vulnerabilities in dependencies. Pick one per repo:

- **Grype** (`grype-scan`, this plugin) runs at `quick`, on every verify,
  and needs only Docker. It covers dependencies only, with ignore rules in
  `.grype.yaml`.
- **Trivy** (`vuln-scan`, `har env add-plugin trivy`) runs at `full` and needs
  the `trivy` binary. It also checks infrastructure as code (Terraform,
  Dockerfiles, Kubernetes) for misconfigurations.

Container images are out of scope for this stage: run `grype <image>` in your
release pipeline, or Trivy's image scan (see its guide).
