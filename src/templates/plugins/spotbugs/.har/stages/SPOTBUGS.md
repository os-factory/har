# SpotBugs: authoring & adaptation guide

The `java-bugs` stage runs the repo's Java build with its
[SpotBugs](https://spotbugs.github.io/) check in the agent's work dir, the way
the repo's CI runs it, and fails when the build fails on the bugs SpotBugs
reports. The threshold, filters and plugins (such as FindSecBugs) stay in the
repo's own build, so the stage agrees with CI.

- **Maven.** `spotbugs-maven-plugin` and its `check` goal, bound in an
  execution or run directly.
- **Gradle.** The `com.github.spotbugs` plugin and its `spotbugsMain` task.

## Prerequisite

The repo's build tool and a JDK. The stage uses `./mvnw` or `./gradlew` when the
repo has one, and otherwise `mvn` or `gradle` on PATH. SpotBugs comes from the
repo's build, at the version it pins.

## Running

```bash
./.har/stages/java-bugs.sh <agent-id>
```

The stage runs one command in the work dir and writes its output to the log.

| Build | Default command |
|---|---|
| `pom.xml` that binds the `check` goal of `spotbugs-maven-plugin` | `mvn -B -ntp verify -DskipTests` |
| Any other `pom.xml` | `mvn -B -ntp compile spotbugs:check` |
| `build.gradle(.kts)` or `settings.gradle(.kts)` | `gradle --console=plain spotbugsMain` |

The Maven default skips tests, since the test stage runs them.
`HARNESS_SPOTBUGS_COMMAND` replaces the command, for example with the profile
or module list CI passes. Before the build, the stage deletes the SpotBugs XML
reports an earlier build left, so the results always come from this run.

| Result | Stage |
|---|---|
| The build fails on SpotBugs bugs (Maven `failed with 2 bugs and 0 errors`, Gradle `SpotBugs ended with exit code 1`) | fail, with every bug's priority, type, message, file and line |
| The build passes and SpotBugs ran | pass, with the number of classes analysed and any bugs the repo's settings let through |
| SpotBugs could not analyse every class (analysis errors, missing classes) | error |
| The build fails before SpotBugs runs (a compile error, a missing task) | error, with the build's error lines |
| The build passes and no SpotBugs check ran | error |
| The build command is missing (exit 127) | error |

The stage reads bugs from `target/spotbugsXml.xml` (Maven, one per module) and
`build/reports/spotbugs/*.xml` (Gradle with `xml.required = true`). With no
Gradle XML report it reads the plugin's console lines, such as `H C NP: Null
pointer dereference of name in demo.Names.length(String)  Dereferenced at
Names.java:[line 8]`. A Gradle build that writes only an HTML report keeps the
bug list there, and the stage names the file (`build/reports/spotbugs/main.html`).
Setting `xml.required = true` in the build lists the bugs in the stage result.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/java-bugs/report.json` | The command, whether SpotBugs ran, every bug and the reports read |
| `.har/artifacts/java-bugs/build.log` | The command and the build's full output |

The stage prints a JSON summary to stdout with `status`, `build_tool`,
`command` and where it came from (`command_from`), `checked`, `check_from`
(`spotbugs:check` or `spotbugs gradle task`), `reports`, `classes_analysed`
(from the XML reports), `html_reports` (when the bug list is only there),
`bugs_count`,
`reason`, and the first 50 bugs with priority, category, type, message, file
and line. Exit code 0 means pass and 1 means fail or error (`status: "error"`
and an `error` message in the JSON).

## Tuning what fails

- **Settings.** The build's `threshold`, `effort`, `failThreshold`,
  `excludeFilterFile` and `includeFilterFile` (Maven), or `reportLevel`,
  `effort`, `excludeFilter` and `ignoreFailures` (Gradle).
- **A false positive.** Tell the person which bug fails and why it looks wrong.
  Adding an exclude filter entry or a `@SuppressFBWarnings` annotation is their
  decision. Fixing a real bug is the agent's work.

## Running it like the repo's CI

When the repo already runs SpotBugs in CI (a workflow step, a Makefile target,
a Gradle `check` that depends on `spotbugsMain`), its CI decides how this stage
is set up. This takes priority over any general instruction to make the stage
pass. Copy the command into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `mvn verify -Pspotbugs`, `./mvnw -pl core -am verify` | `HARNESS_SPOTBUGS_COMMAND="./mvnw -B -ntp -Pspotbugs verify -DskipTests"` |
| `mvn spotbugs:check` after a build step | `HARNESS_SPOTBUGS_COMMAND="./mvnw -B -ntp compile spotbugs:check"` |
| `./gradlew check` or `./gradlew build` | `HARNESS_SPOTBUGS_COMMAND="./gradlew --console=plain spotbugsMain spotbugsTest"` |

Keep Maven's log at its default level. With `-q` the `spotbugs:check` line is
missing and the stage reports that no check ran.

Report to the person, without changing it, any CI setup that looks weak, such
as `failOnError` set to false, `ignoreFailures = true`, a `threshold` of High
that hides Medium bugs, or a SpotBugs step that never fails the job.
