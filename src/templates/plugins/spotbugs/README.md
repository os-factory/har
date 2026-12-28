# SpotBugs plugin

Adds a `java-bugs` stage that runs the repo's Maven or Gradle build with its
[SpotBugs](https://spotbugs.github.io/) check in the agent's work dir, the way
the repo's CI runs it, and fails when the build fails on the bugs SpotBugs
reports.

```bash
har env add-plugin spotbugs
```

The stage runs `mvn -B -ntp verify -DskipTests` when the pom binds the `check`
goal, `mvn -B -ntp compile spotbugs:check` otherwise, or `gradle spotbugsMain`
(the repo's `./mvnw` or `./gradlew` when it has one). Set
`HARNESS_SPOTBUGS_COMMAND` in `.har/harness.env` when CI runs another command.
See `.har/stages/SPOTBUGS.md` after install.
