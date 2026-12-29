# OpenGrep code scan: authoring & adaptation guide

The `opengrep-scan` stage runs [OpenGrep](https://github.com/opengrep/opengrep)
on the agent's work dir with the repo's own rules, and fails when OpenGrep would
fail the repo's CI. OpenGrep is the open-source fork of Semgrep's engine (LGPL
2.1). It matches code against rules written as YAML patterns, and teams use it
for security rules (injection, unsafe calls, hardcoded secrets) and for their
own coding rules.

## Prerequisite

The stage needs the OpenGrep release `HARNESS_OPENGREP_VERSION` names (default
2.2.0). It looks for it in this order.

- **`HARNESS_OPENGREP_BIN`**, or **`opengrep` on PATH**, used only when it
  reports that version. The stage logs why it skips one at another version.
- **The release download.** The stage downloads the release file for this
  machine from GitHub once into `~/.cache/har/opengrep/<version>` (under
  `$XDG_CACHE_HOME` when that is set), about 170 MB for 2.x and 40 MB for 1.x.
  It checks the file against the SHA-256 GitHub records for it, or against
  `HARNESS_OPENGREP_SHA256` when the repo pins one, and refuses a file that
  doesn't match. A cached copy is checked again whenever
  `HARNESS_OPENGREP_SHA256` is set. Delete the folder to download again.

The stage fails fast with a hint when it can't get the binary. OpenGrep sends
nothing anywhere unless a rule source is a registry name or a URL (see below).

## Rules

OpenGrep has no default rules, so `HARNESS_OPENGREP_CONFIG` is required. Set it
to the `--config` values the repo's CI passes, separated by spaces. Each one is
one of these.

- **A rules file or folder in the repo**, such as `.opengrep/` or
  `security/opengrep/rules.yml`. This is the common setup and needs no network.
- **A folder in a rules repo CI checks out** next to the code, such as
  `.opengrep-rules/python/lang/security`. Set `HARNESS_OPENGREP_RULES_REPO` to
  `<https git url>#<commit or tag>`, the repository and ref CI checks out, and
  `HARNESS_OPENGREP_RULES_PATH` to the folder CI checks it out into. The stage
  fetches it once into `~/.cache/har/opengrep/rules` and links it at that folder
  during the scan only, so the rule IDs, `nosemgrep` comments and `--exclude`
  options from CI keep working and the work dir stays clean.
- **A registry name or URL** (`auto`, `p/python`, `https://...`,
  `git+https://...`). OpenGrep downloads these on every run, and `auto` sends
  the project's git URL to the Semgrep Registry. Prefer a pinned file or rules
  repo when CI allows it.

## Running

```bash
./.har/stages/opengrep-scan.sh <agent-id>
```

The stage runs `opengrep scan --error` from the work dir on the folders in
`HARNESS_OPENGREP_PATHS` (default `.`). OpenGrep reads `.semgrepignore` and
`.gitignore` itself, as in CI. Pass or fail comes from OpenGrep's exit code.

| OpenGrep exit | Meaning | Stage |
|---|---|---|
| 0 | No findings | pass |
| 1 | Findings | fail |
| 2, 4, 5, 7, 8 | Bad option, rule pattern, rule YAML, no valid rules, or an unknown language | error |
| 3 | A file could not be parsed | error |

Files OpenGrep reads only in part are listed in `partially_scanned`, as CI logs
show them, and don't change the result.

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/opengrep-scan/report.json` | OpenGrep's JSON report, every finding with its rule, file, line and message |
| `.har/artifacts/opengrep-scan/opengrep.log` | The command, its exit code and OpenGrep's output |
| `.har/artifacts/opengrep-scan/opengrep-debug.log` | OpenGrep's own debug log |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `configs` and
`paths`, `files_scanned`, `findings_count`, `suppressed_count`, `by_severity`,
the 15 rules with the most findings (`by_rule`), `partially_scanned`, `reason`
and the first 50 findings, errors first. Exit code 0 means pass and 1 means
fail or error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Accept a reviewed finding.** Add a `nosemgrep` comment on the line, naming
  the rule, as in CI.

  ```python
  os.system(cmd)  # nosemgrep: no-os-system
  ```

  Some OpenGrep 1.x versions still list these findings in JSON when CI also
  writes SARIF. The stage counts them in `suppressed_count`, apart from the
  findings, so they never fail it.
- **Severity.** `--severity ERROR` in `HARNESS_OPENGREP_ARGS` keeps only the
  rules of that severity, and can be repeated.
- **Files and rules.** `--exclude`, `--include` and `--exclude-rule` in
  `HARNESS_OPENGREP_ARGS` work as in CI.
- **Report only.** `HARNESS_OPENGREP_REPORT_ONLY=1` reports the findings
  without failing the stage, for a CI step with no `--error`.

## Running it like the repo's CI

When the repo already runs OpenGrep (a workflow step, a script CI calls, a
pre-commit hook), its CI decides how this stage is set up. This takes priority
over any general instruction to make the stage pass. Copy the CI setup into
`.har/harness.env`.

| In CI | Setting |
|---|---|
| `--config` (`-c`, `-f`) values | `HARNESS_OPENGREP_CONFIG=".opengrep security/rules.yml"` |
| A rules repo checked out at a ref (`actions/checkout` with `repository:`, `ref:` and `path:`) | `HARNESS_OPENGREP_RULES_REPO="https://github.com/org/rules.git#<ref>"` and `HARNESS_OPENGREP_RULES_PATH=.rules` |
| The paths after the options | `HARNESS_OPENGREP_PATHS="src api"` |
| `--exclude`, `--include`, `--exclude-rule`, `--severity`, `--timeout`, `--max-memory`, `-j`, `--no-git-ignore` | `HARNESS_OPENGREP_ARGS="--exclude generated --severity ERROR"` |
| The release CI installs (an install script with a version, a release download, a `v` tag) | `HARNESS_OPENGREP_VERSION=1.32.0` |
| A SHA-256 CI checks the download against | `HARNESS_OPENGREP_SHA256=<that checksum for this machine's file>` |
| No `--error`, `continue-on-error` or `\|\| true` | `HARNESS_OPENGREP_REPORT_ONLY=1` |

The options for output and exit code (`--json-output`, `--sarif-output`,
`--text-output`, `--error`, `--config`) are refused in `HARNESS_OPENGREP_ARGS`,
since the stage sets those itself. Quotes in `HARNESS_OPENGREP_ARGS` work as in
the CI command, so `--exclude '*/migrations/*'` copies as it is. Extra report
files CI writes don't change what fails, so leave them out. Two findings can differ from a CI log that counts
SARIF results with OpenGrep 1.x, since that version adds the `nosemgrep`
findings to the count. The stage leaves those out.

A CI script that compiles or filters rules before the scan (such as a
`--changed` mode that scans only the files a branch touches) runs in the stage
as the plain scan it ends with. Point `HARNESS_OPENGREP_CONFIG` at the rules it
scans with.

Report to the person, without changing it, any CI setup that looks weak, such as
a step with no `--error`, a scan of a few folders only, many `--exclude-rule`
options, or rules fetched from the registry on every run. When the repo doesn't
run OpenGrep, start with the repo's own rules folder and the defaults.

## OpenGrep and Semgrep

OpenGrep started as a fork of Semgrep's open-source engine and reads the same
rule format. A repo that runs Semgrep in CI uses the Semgrep plugin
(`har env add-plugin semgrep`). For a deeper Rails scan, Rails teams also run
Brakeman (`har env add-plugin brakeman`). Known vulnerable dependencies are a
different check, covered by `osv-scanner`, `trivy` and `grype`.
