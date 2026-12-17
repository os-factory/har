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
  to the `codeql` binary.
- **Nothing.** Without `codeql` on PATH, the stage downloads the CodeQL 2.27.7
  bundle (the CLI plus precompiled queries, about 1 GB, 3 GB unpacked) once into
  `~/.cache/har/codeql` (`$XDG_CACHE_HOME/har/codeql` when that is set, or
  `HARNESS_CODEQL_CACHE`). It checks the archive's SHA-256 against the value
  pinned in the stage before unpacking. Needs `curl`, `tar` and network access to
  github.com. Set `HARNESS_CODEQL_DOWNLOAD=0` to turn the download off.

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
CodeQL language passes without running CodeQL.

Building the database takes from about 20 seconds for a small JavaScript project
to many minutes for a large codebase, so the stage runs on `har env verify --full`.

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

Written to the **main repo root**, not the worktree:

| Path | Content |
|---|---|
| `.har/artifacts/code-scan/<language>.sarif` | CodeQL SARIF results, one file per language |
| `.har/artifacts/code-scan/codeql.log` | CodeQL output (database build and analysis) |

The stage prints a JSON summary to stdout: `status`, `languages`,
`findings_count`, `failing_count`, `accepted_count`, `by_severity` and the first
50 findings (rule, severity, file, line, message), most severe first. Exit code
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
- **CodeQL config file.** The stage reads `.github/codeql/codeql-config.yml` in
  the work dir (or `.yaml`, or the file `HARNESS_CODEQL_CONFIG` names), the same file GitHub
  code scanning uses:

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
