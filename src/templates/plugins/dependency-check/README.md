# OWASP Dependency-Check plugin

Adds a `dependency-check` stage that runs
[OWASP Dependency-Check](https://dependency-check.github.io/DependencyCheck/) in
the agent's work dir, the way the repo's CI runs it, and fails when
Dependency-Check fails on a vulnerability at or above the repo's CVSS threshold.

```bash
har env add-plugin dependency-check
```

The stage runs `mvn -B -ntp dependency-check:check` when the pom uses
`dependency-check-maven`, `gradle dependencyCheckAnalyze` when the Gradle build
applies `org.owasp.dependencycheck`, and the `dependency-check` CLI on the repo
otherwise. Set `HARNESS_DEPENDENCY_CHECK_COMMAND`, or
`HARNESS_DEPENDENCY_CHECK_ARGS` for the CLI, in `.har/harness.env` when CI runs
it another way. See `.har/stages/DEPENDENCY-CHECK.md` after install.
