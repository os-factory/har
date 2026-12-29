# JaCoCo plugin

Adds a `coverage` stage that runs the repo's Maven or Gradle build with its
[JaCoCo](https://www.jacoco.org/jacoco/) coverage rules in the agent's work
dir, the way the repo's CI runs them, and fails when a rule is violated.

```bash
har env add-plugin jacoco
```

The stage runs `mvn -B -ntp verify` or `gradle test
jacocoTestCoverageVerification` (the repo's `./mvnw` or `./gradlew` when it has
one). Set `HARNESS_JACOCO_COMMAND` in `.har/harness.env` when CI runs another
command, and `HARNESS_JACOCO_MIN_COVERAGE` when the build has no coverage rule.
See `.har/stages/JACOCO.md` after install.
