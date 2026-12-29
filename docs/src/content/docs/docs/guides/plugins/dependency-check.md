---
title: "OWASP Dependency-Check"
description: "OWASP Dependency-Check of the repo's dependencies (Maven plugin, Gradle plugin or CLI), run in the slot the way its CI runs it"
---

```bash
har env add-plugin dependency-check
```

This adds a `dependency-check` test stage that runs
[OWASP Dependency-Check](https://dependency-check.github.io/DependencyCheck/)
on the repo's dependencies. The CVSS threshold and suppression files stay in the
repo's own setup, so the stage fails exactly when CI's check would. Each
vulnerability is reported with its dependency, ID, severity and score, such as
`log4j-core-2.14.1.jar: CVE-2021-44228 (10) known exploited`.

For Maven the stage runs `mvn -B -ntp dependency-check:check` (or `verify
-DskipTests` when the pom binds the goal). For Gradle it runs `gradle
dependencyCheckAnalyze`. Other repos get the `dependency-check` CLI, as the
Dependency-Check GitHub Action runs it, with `HARNESS_DEPENDENCY_CHECK_ARGS` for
the Action's `args`. It uses the repo's `./mvnw` or `./gradlew` when there is
one, and `HARNESS_DEPENDENCY_CHECK_COMMAND` replaces the command with the one CI
runs. It joins the `verify` line at `full`.

Dependency-Check needs a local copy of the NVD vulnerability data. With
`NVD_API_KEY` set the stage uses the NVD API. Without a key it uses the data
feed the Dependency-Check project publishes every 24 hours, which downloads in
about a minute.

`har onboard` adds the plugin to repos whose `pom.xml` uses
`dependency-check-maven` whose `build.gradle` or `build.gradle.kts` applies
`org.owasp.dependencycheck`, or whose `gradle/libs.versions.toml` declares it. Reports land in
`.har/artifacts/dependency-check/`. See `.har/stages/DEPENDENCY-CHECK.md` after
install.
