# OSV-Scanner dependency scan: authoring & adaptation guide

The `dependency-scan` stage runs [OSV-Scanner](https://github.com/google/osv-scanner)
on every lockfile in the agent's work dir and fails when a dependency has a known
vulnerability at or above the failure threshold. It matches against the
[OSV database](https://osv.dev), which collects the GitHub Advisory Database,
PyPA, RustSec, the Go vulnerability database and other ecosystem sources. It is
the closest local check to GitHub's dependency review on pull requests.

## Prerequisite

Either of these:

- **`osv-scanner` on PATH.** `brew install osv-scanner`,
  `go install github.com/google/osv-scanner/v2/cmd/osv-scanner@latest`, or a
  binary from [the releases page](https://github.com/google/osv-scanner/releases).
  To use a pinned binary that is not on PATH, set `HARNESS_OSV_BIN` in
  `.har/harness.env` to its path.
- **Docker running.** Without `osv-scanner` on PATH, the stage runs the official
  `ghcr.io/google/osv-scanner` image with the work dir mounted read-only.

The stage fails fast with install hints when neither is available.

**Network.** By default OSV-Scanner sends the name and version of every package
it finds to the osv.dev API (and, for manifests without a lockfile such as
`pom.xml`, asks deps.dev for the transitive dependencies). It needs internet, and
a vulnerability published today can turn the stage red with no code change. See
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

## Artifacts

Written to the **main repo root**, not the worktree:

| Path | Content |
|---|---|
| `.har/artifacts/dependency-scan/report.json` | OSV-Scanner JSON output, every package included (`--all-packages`) |
| `.har/artifacts/dependency-scan/osv-scanner.log` | OSV-Scanner stderr: files scanned, accepted vulnerabilities, tool errors |

The stage prints a JSON summary to stdout: `status`, `database` (`osv.dev` or
`local`), `lockfiles`, `packages`, `findings_count`, `failing_count`, `by_level`
and the first 50 findings, failing ones first. A finding is one vulnerability
(its OSV id and aliases, such as the CVE) in one package version, with the
highest CVSS score OSV has for it. Accepted vulnerabilities are listed on stderr
with their reason. Exit code 0 = pass, 1 = a finding at or above the threshold,
or a tool error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Threshold.** `HARNESS_OSV_SEVERITY` in `.har/harness.env`: `low` (default,
  every finding fails), `medium` (CVSS 4.0 and up), `high` (7.0 and up) or
  `critical` (9.0 and up). Findings below it stay in the report. A finding OSV
  has no score for always fails, since its severity is unknown.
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

The ecosystem names are listed in
[ecosystems.txt](https://osv-vulnerabilities.storage.googleapis.com/ecosystems.txt).
The stage never updates the database: refresh it on a schedule (a daily cron job
is enough). A lockfile whose ecosystem has no zip fails the stage as a tool error.

## OSV-Scanner or Trivy

Both find known vulnerabilities in lockfiles. Pick by what else you need:

- **OSV-Scanner** (`dependency-scan`, quick tier) checks dependencies only, on
  every verify. It uses the OSV database and fails on any finding by default,
  the same as GitHub's dependency review action, so it is the one to pick when
  pull requests are gated by dependency review.
- **Trivy** (`vuln-scan`, full tier) also checks Terraform, Dockerfiles and
  Kubernetes manifests (and container images, with one more command), uses its
  own downloaded database
  and fails at `HIGH,CRITICAL` by default.

Running both reports the same dependency findings twice. If you want Trivy for
its infrastructure checks next to this stage, set `HARNESS_TRIVY_SCANNERS=misconfig`
in `.har/harness.env`.
