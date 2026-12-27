---
title: "JaCoCo"
description: "JaCoCo coverage rules of the repo's Maven or Gradle build, run in the slot the way its CI runs them"
---

```bash
har env add-plugin jacoco
```

This adds a `coverage` test stage that runs the repo's Java build with its
[JaCoCo](https://www.jacoco.org/jacoco/) coverage rules. The rules stay in the
repo's own build, so the stage fails exactly when CI's coverage check would.
Each violated rule is reported with its element, counter, value and limit,
such as `bundle demo: lines covered ratio is 0.33, but expected minimum is
0.80`.

For Maven the stage runs `mvn -B -ntp verify`, where the `check` goal of
`jacoco-maven-plugin` applies the pom's `<rules>`. For Gradle it runs `gradle
test jacocoTestCoverageVerification` with the build's `violationRules`. It uses
the repo's `./mvnw` or `./gradlew` when there is one, and
`HARNESS_JACOCO_COMMAND` replaces the command with the one CI runs. A build
that fails before JaCoCo checks coverage, or that runs no coverage rule, is an
error. For builds that only write reports, `HARNESS_JACOCO_MIN_COVERAGE=80`
fails the stage when line coverage in this run's JaCoCo XML reports is below
80%. It joins the `verify` line at `full`.

`har onboard` adds the plugin to repos whose `pom.xml` sets JaCoCo limits or
whose `build.gradle` or `build.gradle.kts` sets `violationRules`. Reports land
in `.har/artifacts/coverage/`. See `.har/stages/JACOCO.md` after install.
