---
title: "SonarQube (Cloud and Server)"
description: "SonarQube Cloud (SonarCloud) or SonarQube Server analysis of the session worktree. Fails when the quality gate fails."
---

```bash
har env add-plugin sonarcloud   # or: har env add-plugin sonarqube
```

This adds:

- a `code-quality` test stage that analyzes the session worktree with the
  SonarScanner and fails when the project's quality gate fails;
- an adaptation guide (`.har/stages/SONARCLOUD.md`) covering setup, branches,
  coverage and SonarQube Server;
- a `sonar-project.properties` scaffold when nothing in the repository
  configures Sonar yet;
- a CI workflow running the official `sonarqube-scan-action` when `--with-ci` is
  passed (skipped by default).

The plugin works with SonarQube Cloud and with a self-hosted SonarQube Server.
For a server, set `HARNESS_SONAR_HOST_URL` in `.har/harness.env`; no
organization is needed.

The stage needs `SONAR_TOKEN` in the environment (never in `.har/harness.env`)
and Automatic Analysis turned off for the project. When a Maven or Gradle build
carries the Sonar settings, the stage runs the build's own Sonar task, as CI
does. Otherwise it runs `sonar-scanner` when it is on PATH, or `npx
@sonar/scan`. Each slot is analyzed as its own SonarQube Cloud branch, so agent
runs never overwrite the main branch's analysis; branch analysis needs a paid
SonarQube Cloud plan for private projects, or Developer Edition and above on
SonarQube Server. The gate status and the open issues on new code land under
`.har/artifacts/code-quality/`.

Unlike the other security plugins, this stage is not offline: the scanner
uploads the analyzed code to SonarQube Cloud or your server. `har onboard` adds
it when the repository already has a `sonar-project.properties`, or a
`pom.xml`, `build.gradle` or `build.gradle.kts` with Sonar settings.
