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

- **`grype` on PATH.** `brew install grype`, or a binary from
  [the releases page](https://github.com/anchore/grype/releases). To use a pinned
  binary that is not on PATH, set `HARNESS_GRYPE_BIN` in `.har/harness.env` to its path.
- **Docker running.** Without `grype` on PATH, the stage runs the official
  `anchore/grype` image (about 30 MB, pulled from Docker Hub on first use) as your
  user, with the work dir mounted read-only.

The stage fails fast with install hints when neither is available.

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
keeps its Python venv) is skipped. A repo with no packages passes with
`matches_count: 0`. Grype sends only database update requests; your code and
package list stay on the machine.

## Artifacts

Written to the **main repo root**, not the worktree:

| Path | Content |
|---|---|
| `.har/artifacts/grype-scan/report.json` | Grype's full JSON report (matches, ignored matches, database status) |
| `.har/artifacts/grype-scan/grype.log` | Grype's stderr, for tool errors |

The stage prints a JSON summary to stdout: `status`, `severity`, `db`,
`matches_count`, `failing_count`, `ignored_count`, `by_severity`, the first 50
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

On your own machine Grype also reads `~/.grype.yaml` and
`~/.config/grype/config.yaml` when it runs from PATH. Keep project rules in the
repo's `.grype.yaml`.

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
