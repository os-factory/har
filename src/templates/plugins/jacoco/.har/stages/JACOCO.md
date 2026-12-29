# JaCoCo coverage: authoring & adaptation guide

The `coverage` stage runs the repo's Java build with its
[JaCoCo](https://www.jacoco.org/jacoco/) coverage rules in the agent's work
dir, the way the repo's CI runs them, and fails when the agent's change drops
coverage below a rule. The rules stay in the repo's own build, so the stage
agrees with CI.

- **Maven.** `jacoco-maven-plugin` with a `check` execution and its `<rules>`.
  The `check` goal runs in the `verify` phase.
- **Gradle.** The `jacoco` plugin with `jacocoTestCoverageVerification` and its
  `violationRules`.

## Prerequisite

The repo's build tool and a JDK. The stage uses `./mvnw` or `./gradlew` when the
repo has one, and otherwise `mvn` or `gradle` on PATH. JaCoCo comes from the
repo's build, at the version it pins.

## Running

```bash
./.har/stages/coverage.sh <agent-id>
```

The stage runs one command in the work dir and writes its output to the log.

| Build | Default command |
|---|---|
| `pom.xml` at the top of the work dir | `mvn -B -ntp verify` |
| `build.gradle(.kts)` or `settings.gradle(.kts)` | `gradle --console=plain test jacocoTestCoverageVerification` |

`HARNESS_JACOCO_COMMAND` replaces it, for example with the profile or module
list CI passes. Before the build, the stage deletes the JaCoCo XML reports an
earlier build left, so the results always come from this run.

| Result | Stage |
|---|---|
| JaCoCo reports a violated rule (`Rule violated for bundle demo: lines covered ratio is 0.33, but expected minimum is 0.80`) | fail, with every rule's element, counter, value and limit |
| The build passes and a coverage rule ran | pass |
| The build fails before JaCoCo checks coverage (a compile error, a failing test) | error, with the build's error lines |
| The build passes and no coverage rule ran | error, unless `HARNESS_JACOCO_MIN_COVERAGE` is set |
| The build command is missing (exit 127) | error |

A coverage rule counts as run when Maven's log shows the `jacoco:check` goal,
or when Gradle runs `jacocoTestCoverageVerification` and a Gradle build file in
the repo sets `violationRules`. Gradle runs the task even with no rules, so the
stage checks for them.

## A build with no coverage rule

Many builds write JaCoCo reports for a coverage service and set no rule.
`HARNESS_JACOCO_MIN_COVERAGE=80` then fails the stage when line coverage,
summed over this run's XML reports, is below 80%. The stage reads
`target/site/jacoco*/jacoco.xml` (Maven's `report` and `report-aggregate`
goals) and `build/reports/jacoco/*/*.xml` (Gradle's `jacocoTestReport` with
`xml.required = true`). With rules and the setting both present, both apply.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/coverage/report.json` | The command, whether a rule ran, every violated rule, the line coverage and the reports read |
| `.har/artifacts/coverage/build.log` | The command and the build's full output |

The stage prints a JSON summary to stdout with `status`, `build_tool`,
`command` and where it came from (`command_from`), `checked`, `rules_from`
(`jacoco:check` or `jacocoTestCoverageVerification`), `line_coverage`,
`min_coverage`, `reports`, `violations_count`, `reason`, and the first 50
violations with element, name, counter, value, actual, limit and expected.
Exit code 0 means pass and 1 means fail or error (`status: "error"` and an
`error` message in the JSON).

## Tuning what fails

- **Rules.** The limits in the build's `<rules>` or `violationRules`, and the
  classes they exclude.
- **An intended drop.** Tell the person which rule fails and by how much, and
  what the change leaves untested. Lowering a limit or excluding a class is
  their decision. Adding the missing tests is the agent's work.

## Running it like the repo's CI

When the repo already checks coverage in CI (a workflow step, a Makefile
target, a Gradle `check` that depends on `jacocoTestCoverageVerification`), its
CI decides how this stage is set up. This takes priority over any general
instruction to make the stage pass. Copy the command into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `mvn verify -Pcoverage`, `./mvnw -pl core -am verify` | `HARNESS_JACOCO_COMMAND="./mvnw -B -ntp -Pcoverage verify"` |
| `./gradlew check` or `./gradlew build` with the verification task wired into it | `HARNESS_JACOCO_COMMAND="./gradlew --console=plain check"` |
| A coverage service threshold (Codecov `target: 80%`) and no JaCoCo rule | `HARNESS_JACOCO_MIN_COVERAGE=80` |

Keep Maven's log at its default level. With `-q` the `jacoco:check` line is
missing and the stage reports that no rule ran.

Report to the person, without changing it, any CI setup that looks weak, such
as `haltOnFailure` set to false, a rule with a minimum of 0, or a coverage step
that never fails the job.
