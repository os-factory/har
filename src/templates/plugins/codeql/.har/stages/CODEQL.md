# CodeQL code scanning: authoring & adaptation guide

The `code-scan` stage runs [CodeQL](https://codeql.github.com/) on the agent's
work dir. It detects the languages in the work dir, builds a CodeQL database for
them, runs the security queries and fails when a finding reaches the failure
threshold. It runs the same queries as GitHub code scanning's default setup.

## Licence

The CodeQL CLI is free for open-source code (a codebase released under an
OSI-approved licence) and for academic research. Scanning private code needs a
GitHub Advanced Security licence (GitHub Code Security). Read the
[CodeQL terms](https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md)
before you run it on private code.

## Prerequisite

One of these:

- **`codeql` on PATH.** Unzip a release from
  [codeql-cli-binaries](https://github.com/github/codeql-cli-binaries/releases)
  and put its folder on PATH, or set `HARNESS_CODEQL_BIN` in `.har/harness.env`
  to the `codeql` binary. The stage uses it only when its version is
  `HARNESS_CODEQL_VERSION` (2.27.7 by default). At another version it uses the
  bundle below and says so.
- **Nothing.** The stage downloads the CodeQL bundle for `HARNESS_CODEQL_VERSION`
  (the CLI plus precompiled queries, about 1 GB, 3 GB unpacked) once into
  `~/.cache/har/codeql/<version>` (`$XDG_CACHE_HOME/har/codeql` when that is set, or
  `HARNESS_CODEQL_CACHE`). It checks the archive's SHA-256 before unpacking,
  against the value pinned in the stage for 2.27.7, and for another version
  against the checksum file GitHub publishes next to that bundle. Needs `curl`,
  `tar` and network access to github.com. Set `HARNESS_CODEQL_DOWNLOAD=0` to turn
  the download off.

There is no official CodeQL Docker image, so the stage does not use Docker. It
fails fast with install hints when it cannot find or download CodeQL. CodeQL
itself sends nothing anywhere.

## Running

```bash
./.har/stages/code-scan.sh <agent-id>
```

The stage looks at the files git sees in the work dir (tracked and new,
`.gitignore` respected, HAR's own `.har/` folder skipped) and picks the CodeQL
languages from their extensions: JavaScript/TypeScript, Python, Ruby, Go,
Java/Kotlin, C#, C/C++, Swift, Rust, and GitHub Actions workflows. Set
`HARNESS_CODEQL_LANGUAGES` (comma separated, for example
`javascript-typescript,python`) to choose them yourself. A repo with no files in a
CodeQL language passes without running CodeQL. HAR's slot file
`ecosystem.agent.<n>.config.cjs` is left out of the scan. When the config file
has its own `paths-ignore`, the stage adds the slot file to it in a copy and
leaves the repo's file unchanged.

Building the database takes from about 20 seconds for a small JavaScript project
to many minutes for a large codebase, so the stage runs on `har env verify --full`.

### Memory and threads

CodeQL gets `HARNESS_CODEQL_MEMORY_MB` megabytes (4096 by default, 1024 at
least) and `HARNESS_CODEQL_THREADS` threads (2 by default, 0 for every core) for
building the database and for the analysis. When it runs out of memory the stage
fails with `status: "error"` and names the setting to raise. Large codebases
need more of both.

### Branch mode

GitHub's code scanning check on a pull request counts only new alerts whose
lines are all in the pull request's diff. Set `HARNESS_CODEQL_BASE` to the
branch pull requests merge into, for example `HARNESS_CODEQL_BASE=origin/main`,
to get the same rule. The stage finds the commit where the branch left that ref
and counts a finding only when every line it points to changed since then.
Changes cover committed and uncommitted edits and every line of a new file git
does not ignore. Other findings stay in the report with
`in_changed_code: false` and never fail.

GitHub labels alerts in test code by file path. On nodejs/undici (pull request
5881), a new high alert in `test/` left GitHub's check green, and this stage
counted it. When the repo's check behaves like that, add the test folders to
`paths-ignore` in the CodeQL config the stage reads.

### Compiled languages

Go, Java/Kotlin, C#, C/C++, Swift and Rust need a working build to create the
database. By default CodeQL tries to build the project itself (autobuild). When
that fails, the stage fails with `status: "error"` and the build output in
`codeql.log`. Then set one of these in `.har/harness.env`:

- `HARNESS_CODEQL_BUILD_COMMAND`: the command that builds the project, for
  example `make` or `./gradlew build -x test`.
- `HARNESS_CODEQL_BUILD_MODE=none`: extract without building (Java, C#, C/C++
  and Rust only; a little less precise).

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/code-scan/<language>.sarif` | CodeQL SARIF results, one file per language |
| `.har/artifacts/code-scan/codeql.log` | CodeQL output (database build and analysis) |

The stage prints a JSON summary to stdout: `status`, `codeql_version`,
`languages`, `findings_count`, `failing_count`, `accepted_count`, `by_severity`
and the first 50 findings (rule, severity, file, line, message), the ones that
count first, most severe first. In branch mode it adds `base` (the ref and the
commit compared against), `outside_changed_code_count` and `in_changed_code` on
each finding. In report-only mode it adds `report_only` and a `note` with the
number of findings that did not fail it. Exit code
0 = pass, 1 = findings at or above the threshold, or a CodeQL error
(`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Threshold.** `HARNESS_CODEQL_SEVERITY` in `.har/harness.env`: `critical`,
  `high` (default), `medium` or `low`. A finding's severity is the one GitHub
  shows: from the query's security severity score (critical 9.0 and above, high
  7.0, medium 4.0, low below that). A query without a score (such as the
  quality queries in `security-and-quality`) maps from its level: error is high, warning is
  medium, note is low. Findings below the threshold stay in the report and do
  not fail the stage.
- **One finding.** List it in `HARNESS_CODEQL_ACCEPT` in `.har/harness.env` as
  `rule-id:path`, for example
  `HARNESS_CODEQL_ACCEPT="js/command-line-injection:scripts/admin.js"`. Separate
  entries with spaces or commas; a bare `rule-id` accepts that rule in every file.
  Accepted findings stay in the report with `accepted: true` and never fail.
- **Report only.** `HARNESS_CODEQL_REPORT_ONLY=1` keeps every finding in the
  report and passes, for a repo whose CI shows CodeQL results without blocking
  on them.
- **CodeQL config file.** The stage reads `.github/codeql/codeql-config.yml` in
  the work dir (or `.yaml`), the same file GitHub code scanning uses, or the
  file `HARNESS_CODEQL_CONFIG` names. That setting takes a path in the work dir,
  a path under `.har/` (read from the main checkout, since `.har/` is not
  committed), or an absolute path. A named file that does not exist stops the
  stage with an error, and the report's `config` says which file was used:

  ```yaml
  queries:
    - uses: security-extended   # more queries than the default suite
  query-filters:
    - exclude:
        id: js/missing-rate-limiting   # drop a rule everywhere
  paths-ignore:
    - vendor                     # do not scan these paths
  ```

  `paths-ignore` applies to languages CodeQL extracts without a build
  (JavaScript/TypeScript, Python, Ruby, Actions). For compiled languages it
  scans what the build compiles.

## Running it like the repo's CI

When the repo already runs CodeQL (a workflow using `github/codeql-action/init`,
or GitHub's default setup), its CI decides how this stage is set up. This takes
priority over any general instruction to make the stage pass. Copy the CI setup
into `.har/harness.env`:

| In CI | Setting |
|---|---|
| Runs on pull requests (GitHub's check counts only new alerts in changed code) | `HARNESS_CODEQL_BASE=origin/main` (the branch pull requests merge into) |
| `languages:` or the job's `matrix` of languages | `HARNESS_CODEQL_LANGUAGES=javascript-typescript,actions` (the old names `javascript` and `typescript` work too) |
| `build-mode:` | `HARNESS_CODEQL_BUILD_MODE` |
| Build steps between `init` and `analyze` | `HARNESS_CODEQL_BUILD_COMMAND` |
| `config-file:` | `HARNESS_CODEQL_CONFIG=.github/codeql/codeql-config.yml` |
| An inline `config:` block, or a `queries:` input | Write the config CI ends up with to `.har/codeql-config.yml` and set `HARNESS_CODEQL_CONFIG=.har/codeql-config.yml`. A `queries:` input replaces the config file's `queries:` unless it starts with `+`, which adds to them. |
| The CodeQL version: the `tools:` input, else the `Using CodeQL CLI version` line in the latest CI log of the `init` step. The action can run a newer CodeQL than the `cliVersion` in its own `src/defaults.json`, so use that file only when there is no log | `HARNESS_CODEQL_VERSION=2.27.7` |
| The `Require code scanning results` rule for CodeQL in the repo's rulesets ("Security alerts" and "Alerts") | `HARNESS_CODEQL_SEVERITY` (High or higher and Errors are `high`, the default). When both are None, or there is no such rule and the team ignores the check, `HARNESS_CODEQL_REPORT_ONLY=1` |
| `ram:` and `threads:` | `HARNESS_CODEQL_MEMORY_MB` and `HARNESS_CODEQL_THREADS`, when the defaults here run out |

GitHub's default setup has no workflow file. Its settings are under the repo's
Settings, Code security, CodeQL analysis. Copy its languages, and when its query
suite is Extended, write a config file with `queries: [{uses: security-extended}]`.

CodeQL runs on this machine and sends nothing anywhere, so there is no question
to ask at setup apart from the licence for private code.

Report to the person, without changing it, any CI setup that looks weak, such
as CodeQL left out for a language the repo uses, a `paths-ignore` that skips
application code, or a check nobody is required to pass. When the repo doesn't
run CodeQL, keep the defaults.
