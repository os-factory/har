# OSV-Scanner dependency scan: authoring & adaptation guide

The `dependency-scan` stage runs [OSV-Scanner](https://github.com/google/osv-scanner)
on every lockfile in the agent's work dir and fails when a dependency has a known
vulnerability at or above the failure threshold. It matches against the
[OSV database](https://osv.dev), which collects the GitHub Advisory Database,
PyPA, RustSec, the Go vulnerability database and other ecosystem sources. It is
the closest local check to GitHub's dependency review on pull requests. With
`HARNESS_OSV_BASE` it fails only on the vulnerabilities the work dir adds, as
OSV-Scanner's own pull request workflow does.

## Prerequisite

Either of these:

- **`osv-scanner` on PATH at the version set.** `brew install osv-scanner`,
  `go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.8.0`, or a
  binary from [the releases page](https://github.com/google/osv-scanner/releases).
  To use a pinned binary that is not on PATH, set `HARNESS_OSV_BIN` in
  `.har/harness.env` to its path.
- **Docker running.** Otherwise the stage runs the official
  `ghcr.io/google/osv-scanner` image at the version set, with the work dir
  mounted read-only, limited to `HARNESS_OSV_MEMORY_MB` megabytes of memory
  (default 4096, enough for Go call analysis on a large repo) and 2 CPUs.
  Running out of memory fails the stage and names the setting.

The version is `HARNESS_OSV_VERSION` (default `2.8.0`, the release this stage is
tested with). The stage uses an installed `osv-scanner` only at that version.
Otherwise it runs the image at the version set, and fails fast with install
hints when Docker is not running.

**Network.** By default OSV-Scanner sends the name and version of every package
it finds to the osv.dev API (and, for manifests without a lockfile such as
`pom.xml`, asks deps.dev for the transitive dependencies). It needs internet, and
a vulnerability published today can turn the stage red with no code change
(`HARNESS_OSV_BASE` limits that to the packages the work dir changes). See
[Offline mode](#offline-mode) to scan against a local copy instead.

## Running

```bash
./.har/stages/dependency-scan.sh <agent-id>
```

The stage runs `osv-scanner scan source -r` on the work dir: every lockfile and
manifest it knows (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`,
`poetry.lock`, `uv.lock`, `requirements.txt`, `go.mod`, `Cargo.lock`,
`Gemfile.lock`, `composer.lock`, `pom.xml`, `gradle.lockfile` and more), in every
folder, with `.gitignore` respected (so `node_modules/` is skipped). A repo with
no lockfile passes with `lockfiles: 0`.

`HARNESS_OSV_ARGS` replaces that default with the scan arguments CI passes:
folders, lockfiles (`--lockfile=web/package-lock.json`), `--config`,
`--x-exclude`, `--no-resolve`, `--call-analysis`, `--licenses` and the rest
(`osv-scanner scan source --help`). It is split on spaces, so write
`--lockfile=path` with `=`. Paths stay inside the repo. The options for the
output and offline mode are refused there, since the stage sets those itself.
Without `--allow-no-lockfiles`, a scan that finds no lockfile is an error, as
with the plain `osv-scanner` command. The `google/osv-scanner-action` action and
its reusable workflows turn that error into a warning and pass.

**Only what the branch adds.** Set `HARNESS_OSV_BASE` to the branch pull
requests merge into (`origin/main`). The stage then also scans the tracked files
of the commit where the work dir's branch left it (the merge base) and fails
only on the vulnerabilities new to the work dir, matched by lockfile and
package as OSV-Scanner's reporter does. Changes made on the base branch since
then don't count, as in CI, which scans the branch merged into it. A lockfile
that only moved adds nothing. The summary's `base` and `new_count` show the
comparison.

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/dependency-scan/report.json` | OSV-Scanner JSON output: the packages with vulnerabilities or other problems, as in CI (no `--all-packages`, which makes osv-scanner run Go call analysis even on clean code). The summary's `lockfiles` and `packages` come from the log |
| `.har/artifacts/dependency-scan/osv-scanner.log` | OSV-Scanner stderr: files scanned, accepted vulnerabilities, tool errors |
| `.har/artifacts/dependency-scan/base-report.json`, `base-osv-scanner.log` | The same for the `HARNESS_OSV_BASE` scan |

The stage prints a JSON summary to stdout: `status`, `version`, `database`
(`osv.dev` or `local`), `args`, `base`, `lockfiles`, `packages`,
`findings_count`, `new_count`, `failing_count`, `by_level`, license and
deprecation problems, a `note` when findings don't fail the stage, and the first
50 findings, failing ones first. A finding is one vulnerability
(its OSV id and aliases, such as the CVE) in one package version, with the
highest CVSS score OSV has for it. Accepted vulnerabilities are listed on stderr
with their reason. Exit code 0 = pass, 1 = a finding at or above the threshold,
or a tool error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Threshold.** `HARNESS_OSV_SEVERITY` in `.har/harness.env`: `low` (default,
  every finding fails), `medium` (CVSS 4.0 and up), `high` (7.0 and up) or
  `critical` (9.0 and up). Findings below it stay in the report. A finding OSV
  has no score for always fails, since its severity is unknown.
- **Uncalled and unimportant.** As with the plain `osv-scanner` command, a
  vulnerability that call analysis (`--call-analysis`) shows is never called, or
  that is marked unimportant, does not fail the stage unless `HARNESS_OSV_ARGS`
  has `--all-vulns`. The action's reporter (`google/osv-scanner-action` and its
  reusable workflows) also passes uncalled ones, but fails on unimportant ones.
  Only Debian and Ubuntu packages carry that mark, from an OS package list, never
  a language lockfile. When the repo's scan includes such packages and CI uses
  the action, tell the person HAR can pass where CI fails. License violations (`--licenses`) and deprecated packages
  (`--x-flag-deprecated-packages`) fail it.
- **Report only.** `HARNESS_OSV_REPORT_ONLY=1` passes the stage with the findings
  in the report and a `note` that counts them, for a CI that never fails on
  OSV-Scanner.
- **Accept a vulnerability.** Add it to `osv-scanner.toml` with a reason, next
  to the lockfile it applies to:

  ```toml
  [[IgnoredVulns]]
  id = "CVE-2020-8203"              # the OSV id or any alias (GHSA, CVE)
  reason = "zipObjectDeep is never called, see TICKET-123"
  effectiveUntil = 2027-03-31       # optional: the acceptance expires
  ```

  Always write a reason: the stage prints it for every accepted vulnerability,
  and the file is reviewed with the change that adds it.
- **Ignore a package.** `[[PackageOverrides]]` with `name`, `ecosystem`, `group`
  (for example `dev`), `vulnerability.ignore = true` and a `reason`. See the
  [configuration docs](https://google.github.io/osv-scanner/configuration/).
- **Monorepos.** An `osv-scanner.toml` applies only to the lockfiles in its own
  folder, not to subfolders. Put one next to each lockfile that needs it.

## Offline mode

Set `HARNESS_OSV_OFFLINE=1` to match against a local database and send nothing
over the network. The database lives in `OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY`
(default `~/.cache/osv-scanner`; set it in `.har/harness.env` to move it, and a
relative path is read from the work dir), one zip per ecosystem:

```bash
DB=~/.cache/osv-scanner/osv-scalibr
for eco in npm PyPI Go; do
  mkdir -p "$DB/$eco"
  curl -fsSL -o "$DB/$eco/all.zip" "https://osv-vulnerabilities.storage.googleapis.com/$eco/all.zip"
done
```

In offline mode the Docker run has no network. The ecosystem names are listed in
[ecosystems.txt](https://osv-vulnerabilities.storage.googleapis.com/ecosystems.txt).
The stage never updates the database: refresh it on a schedule (a daily cron job
is enough). A lockfile whose ecosystem has no zip fails the stage as a tool error.

## Running it like the repo's CI

When the repo already runs OSV-Scanner (the `google/osv-scanner-action`
reusable workflows, the action itself, or `osv-scanner` in a workflow step or a
Makefile), its CI decides how this stage is set up. This takes priority over any
general instruction to make the stage pass. Copy the CI setup into
`.har/harness.env`:

| In CI | Setting |
|---|---|
| `osv-scanner-reusable-pr.yml` on pull requests (fails only on new vulnerabilities) | `HARNESS_OSV_BASE=origin/main` (the branch pull requests merge into) |
| `osv-scanner-reusable.yml`, the action, or `osv-scanner` run directly | no `HARNESS_OSV_BASE` (every finding counts) |
| The workflow's `scan-args:` or the command's arguments (`-r ./`, `--lockfile=...`, `--config=...`, `--x-exclude=...`, `--no-resolve`) | `HARNESS_OSV_ARGS="-r --x-exclude=docs ./"` |
| The action or its reusable workflows, without `--allow-no-lockfiles=false` | Add `--allow-no-lockfiles` to `HARNESS_OSV_ARGS`, since the action passes a scan that finds no lockfile |
| The release CI runs (the tag or the `# v2.8.0` comment after the commit in `uses:`, or the installed version) | `HARNESS_OSV_VERSION=2.8.0` |
| `fail-on-vuln: false`, `continue-on-error`, `\|\| true` | `HARNESS_OSV_REPORT_ONLY=1` |
| `--offline-vulnerabilities` with a downloaded database | `HARNESS_OSV_OFFLINE=1` and the database (see [Offline mode](#offline-mode)) |

Each release of `google/osv-scanner-action` runs the OSV-Scanner release with
the same number. Leave `HARNESS_OSV_SEVERITY` at `low`, since CI has no
severity threshold.

OSV-Scanner checks packages online by default, in CI and here. Tell the person
once, at setup, what that sends and ask:

> OSV-Scanner checks your dependencies against osv.dev, as your CI does. It
> sends the name and version of each package to osv.dev and, for manifests
> without a lockfile, to deps.dev. Keep that, or scan against a local copy of
> the database that you download and refresh yourself?

Keep it online when the answer is to keep it or there is no answer. Set
`HARNESS_OSV_OFFLINE=1` and set up the database when they choose the local copy.

Report to the person, without changing it, any CI setup that looks weak, such
as a step that can't fail, a scan of one lockfile when the repo has several,
or many vulnerabilities accepted without a reason. When the repo doesn't run
OSV-Scanner, keep the defaults.

## OSV-Scanner or Trivy

Both find known vulnerabilities in lockfiles. Pick by what else you need:

- **OSV-Scanner** (`dependency-scan`, quick tier) checks dependencies only, on
  every verify. It uses the OSV database and fails on any finding by default.
  With `HARNESS_OSV_BASE` it fails only on what the branch adds, like GitHub's
  dependency review action, so it is the one to pick when pull requests are
  gated by dependency review.
- **Trivy** (`vuln-scan`, full tier) also checks Terraform, Dockerfiles and
  Kubernetes manifests (and container images, with one more command), uses its
  own downloaded database
  and fails at `HIGH,CRITICAL` by default.

Running both reports the same dependency findings twice. If you want Trivy for
its infrastructure checks next to this stage, set `HARNESS_TRIVY_SCANNERS=misconfig`
in `.har/harness.env`.
