---
title: "SonarQube Cloud"
description: "SonarQube Cloud (SonarCloud) analysis of the session worktree — fails when the quality gate fails."
---

```bash
har env add-plugin sonarcloud
```

This adds:

- a `code-quality` test stage that analyzes the session worktree with the
  SonarScanner and fails when the project's quality gate fails;
- an adaptation guide (`.har/stages/SONARCLOUD.md`) covering setup, branches,
  coverage and SonarQube Server;
- a `sonar-project.properties` scaffold when the repository has none;
- a CI workflow running the official `sonarqube-scan-action` when `--with-ci` is
  passed (skipped by default).

The stage needs `SONAR_TOKEN` in the environment (never in `.har/harness.env`)
and Automatic Analysis turned off for the project. It runs `sonar-scanner` when
it is on PATH, otherwise `npx @sonar/scan`. Each slot is analyzed as its own
SonarQube Cloud branch, so agent runs never overwrite the main branch's
analysis; branch analysis of private projects needs a paid plan. The gate
status and the open issues on new code land under
`.har/artifacts/code-quality/`.

Unlike the other security plugins, this stage is not offline: the scanner
uploads the analyzed code to SonarQube Cloud. `har onboard` adds it when the
repository already has a `sonar-project.properties`.
