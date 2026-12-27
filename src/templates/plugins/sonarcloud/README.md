# SonarQube plugin (Cloud and Server)

Add a SonarQube stage to your harness so agents see the project's quality gate
(bugs, vulnerabilities, code smells, coverage and duplication on new code)
before the change lands. It works with SonarQube Cloud (formerly SonarCloud) and
with a self-hosted SonarQube Server.

```bash
har env add-plugin sonarcloud            # or sonarqube; --with-ci to include the GitHub workflow
```

## What this installs

| File | Purpose |
|------|---------|
| `.har/stages/code-quality.sh` | Stage runner — scans the session worktree and waits for the quality gate |
| `.har/stages/SONARCLOUD.md` | Adaptation guide: setup, branches, coverage, SonarQube Server |
| `sonar-project.properties` | Project settings scaffold (only when nothing in the repo configures Sonar yet) |
| `.github/workflows/sonarcloud.yml` | Optional CI workflow (`--with-ci`) — official `sonarqube-scan-action` recipe |

Full verify (`verify --full`) runs the stage. The gate status and new-code
issues land under `.har/artifacts/code-quality/`. The analysis lives on the
server, not in the files, so the stage has `"reuse": false`: a line gate always
runs it, never "already passed on this tree".

## Requirements

- A SonarQube Cloud project with **Automatic Analysis turned off**, or a project
  on your SonarQube Server (set `HARNESS_SONAR_HOST_URL`)
- `SONAR_TOKEN` exported in your shell (never in `.har/harness.env`)
- `sonar-scanner` on PATH, or Node.js (the stage falls back to `npx @sonar/scan`).
  A Maven or Gradle build with Sonar settings runs its own Sonar task instead.

The scanner uploads the analyzed code to SonarQube Cloud or your server. Branch
analysis needs a paid SonarQube Cloud plan for private projects, or Developer
Edition and above on SonarQube Server — see `.har/stages/SONARCLOUD.md`.

## Quick start after install

```bash
# edit sonar-project.properties: sonar.organization + sonar.projectKey
export SONAR_TOKEN=<token>
har env launch 1
./.har/stages/code-quality.sh 1
har env verify 1 --full
```
