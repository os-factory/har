---
title: "SpotBugs"
description: "SpotBugs check of the repo's Maven or Gradle build, run in the slot the way its CI runs it"
---

```bash
har env add-plugin spotbugs
```

This adds a `java-bugs` test stage that runs the repo's Java build with its
[SpotBugs](https://spotbugs.github.io/) check. The threshold, filters and
plugins such as FindSecBugs stay in the repo's own build, so the stage fails
exactly when CI's SpotBugs check would. Each bug is reported with its priority,
type, message, file and line, such as `High NP_ALWAYS_NULL: Null pointer
dereference of name in demo.Names.length(String) (demo/Names.java:8)`.

For Maven the stage runs `mvn -B -ntp verify -DskipTests` when the pom binds
the `check` goal of `spotbugs-maven-plugin`, and `mvn -B -ntp compile
spotbugs:check` otherwise. For Gradle it runs `gradle spotbugsMain`. It uses the
repo's `./mvnw` or `./gradlew` when there is one, and `HARNESS_SPOTBUGS_COMMAND`
replaces the command with the one CI runs. A build that fails before SpotBugs
runs, or that runs no SpotBugs check, is an error. It joins the `verify` line
at `full`.

`har onboard` adds the plugin to repos whose `pom.xml` uses
`spotbugs-maven-plugin` or whose `build.gradle` or `build.gradle.kts` applies
`com.github.spotbugs`. Reports land in `.har/artifacts/java-bugs/`. See
`.har/stages/SPOTBUGS.md` after install.
