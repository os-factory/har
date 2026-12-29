# OWASP Dependency-Check: authoring & adaptation guide

The `dependency-check` stage runs
[OWASP Dependency-Check](https://dependency-check.github.io/DependencyCheck/)
in the agent's work dir, the way the repo's CI runs it, and fails when
Dependency-Check fails on a vulnerability at or above the repo's CVSS
threshold. The threshold and suppression files stay in the repo's own setup,
so the stage agrees with CI.

- **Maven.** `dependency-check-maven` and its `check` (or `aggregate`) goal,
  bound in an execution or run directly.
- **Gradle.** The `org.owasp.dependencycheck` plugin and its
  `dependencyCheckAnalyze` task.
- **CLI.** The `dependency-check` command line, as the
  `dependency-check/Dependency-Check_Action` GitHub Action runs it.

## Prerequisite

A JDK. For Maven and Gradle repos, the repo's build tool: the stage uses
`./mvnw` or `./gradlew` when the repo has one, and otherwise `mvn` or `gradle`
on PATH. Dependency-Check comes from the repo's build, at the version it pins.

For the CLI the stage uses `HARNESS_DEPENDENCY_CHECK_BIN`, or `dependency-check`
on PATH, when it reports `HARNESS_DEPENDENCY_CHECK_VERSION` (default 13.1.0).
Otherwise it downloads that release from GitHub once into
`~/.cache/har/dependency-check/<version>` (under `$XDG_CACHE_HOME` when that is
set), about 30 MB. It checks the archive against the SHA-256 Maven Central
publishes for it, or against `HARNESS_DEPENDENCY_CHECK_SHA256`, and refuses an
archive that doesn't match.

### Vulnerability data

Dependency-Check keeps a local copy of the NVD vulnerability data (about 270 MB)
and updates it before each scan. Maven keeps it in the local Maven repository,
Gradle in `~/.gradle/dependency-check-data`, and the CLI in its install folder.

The NVD API refuses most downloads that come without an API key. So when
`NVD_API_KEY` is not set, the stage points Dependency-Check at the data feed the
Dependency-Check project publishes from the NVD API every 24 hours. The first
download then takes about a minute, and later updates take seconds.

- **`NVD_API_KEY`** set in the environment: the stage passes it to
  Dependency-Check (Maven `nvdApiKeyEnvironmentVariable`, the Gradle `nvd.apiKey`,
  a properties file for the CLI) and uses the NVD API, as CI usually does.
- **`HARNESS_DEPENDENCY_CHECK_DATAFEED`**: another feed URL with a `{0}`
  placeholder (a company mirror), or `none` to use the NVD API without a key.

A data feed or API key the repo's own build sets takes priority over both.

## Running

```bash
./.har/stages/dependency-check.sh <agent-id>
```

| Repo | Default command |
|---|---|
| `pom.xml` that binds the `check` or `aggregate` goal of `dependency-check-maven` | `mvn -B -ntp verify -DskipTests` |
| Any other `pom.xml` that uses `dependency-check-maven` | `mvn -B -ntp dependency-check:check` |
| A Gradle build that applies `org.owasp.dependencycheck` | `gradle --console=plain dependencyCheckAnalyze` |
| Anything else | `dependency-check --scan . --format JSON --format HTML` with `HARNESS_DEPENDENCY_CHECK_ARGS`, after `HARNESS_DEPENDENCY_CHECK_BUILD` when it is set |

For Maven the stage adds `-Dformats=HTML,JSON` and the data feed
(`-DnvdDatafeedUrl`). For Gradle it adds an init script that sets the same, since
the Gradle plugin reads no `-D` properties. `HARNESS_DEPENDENCY_CHECK_COMMAND`
replaces the command, and the stage still adds these when it starts with `mvn`,
`./mvnw`, `gradle` or `./gradlew`. The CLI skips `.git` and `.har`, and writes
its reports to the artifact folder. Before the run the stage deletes the
`dependency-check-report.json` files an earlier run left, so the results always
come from this run.

| Result | Stage |
|---|---|
| Dependency-Check fails on the threshold (Maven and CLI `CVSS score greater than or equal to '7.0'`, Gradle `greater than '7.0'`, CLI exit 15) | fail, with each vulnerability at or above the threshold |
| Dependency-Check finishes under the threshold | pass, listing any vulnerabilities below it |
| Some CLI analyzers fail (exit 14, such as the .NET analyzer without `dotnet`, or a Maven Central timeout), so the CLI skips its threshold check | fail when its report has a vulnerability at or above `--failOnCVSS`, error otherwise, naming each failed analyzer and its fix |
| The data update fails (NVD refuses the download, an old Dependency-Check can't store current data) | error, with the reason |
| The build fails, or the command is missing | error, with the build's error lines |
| The command runs no Dependency-Check | error |

Each vulnerability is reported with its dependency, package, ID (a CVE or GHSA),
severity, score (the highest of its CVSS v4, v3 and v2 scores), and whether CISA
lists it as known exploited.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/dependency-check/report.json` | The command, the reports read, and every vulnerability |
| `.har/artifacts/dependency-check/dependency-check.log` | The command and its full output |
| `.har/artifacts/dependency-check/cli/` | The CLI's JSON and HTML reports |

The stage prints a JSON summary to stdout with `status`, `mode` (`maven`,
`gradle` or `cli`), `command` and where it came from (`command_from`),
`nvd_data`, `reports`, `dependencies_scanned`, `threshold`, `suppressed`,
`vulnerabilities_count`, `reason`, `note`, and the first 50 vulnerabilities.
Exit code 0 means pass and 1 means fail or error (`status: "error"` and an
`error` message in the JSON).

## Tuning what fails

- **Threshold.** `failBuildOnCVSS` (Maven, Gradle) or `--failOnCVSS` (CLI).
  Without one, Dependency-Check never fails, and the stage says so.
- **A false positive, or an accepted risk.** Tell the person which
  vulnerability fails and why it looks wrong. Adding it to the suppression file
  is their decision. Upgrading the dependency is the agent's work.

## Running it like the repo's CI

When the repo already runs Dependency-Check in CI (a workflow step, the GitHub
Action, a Maven profile), its CI decides how this stage is set up. This takes
priority over any general instruction to make the stage pass. Copy the setup
into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `mvn -Powasp verify`, `./mvnw dependency-check:aggregate` | `HARNESS_DEPENDENCY_CHECK_COMMAND="./mvnw -B -ntp dependency-check:aggregate"` |
| `./gradlew dependencyCheckAggregate` | `HARNESS_DEPENDENCY_CHECK_COMMAND="./gradlew --console=plain dependencyCheckAggregate"` |
| The GitHub Action's `args` (`--failOnCVSS 7 --suppression suppressions.xml --enableRetired`) | `HARNESS_DEPENDENCY_CHECK_ARGS="--failOnCVSS 7 --suppression suppressions.xml --enableRetired"` |
| The GitHub Action's `path` | `HARNESS_DEPENDENCY_CHECK_SCAN="frontend backend/target"` |
| A build step before the Action (`mvn install -DskipTests`, `npm ci`) | `HARNESS_DEPENDENCY_CHECK_BUILD="mvn -B -ntp install -DskipTests"` |

The Action runs the latest CLI with data built into its image, so its
`--noupdate` and `--out` options are dropped with a note. Keep Maven's log at
its default level: with `-q` the stage can't read the threshold message.

Report to the person, without changing it, any CI setup that looks weak, such
as no `failBuildOnCVSS` or `--failOnCVSS` (Dependency-Check then never fails),
a threshold of 11, a step with `continue-on-error`, or a Dependency-Check older
than 12.1.0, which the project marks as a mandatory upgrade.
