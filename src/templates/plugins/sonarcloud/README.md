# SonarQube Cloud plugin

Add a SonarQube Cloud (formerly SonarCloud) stage to your harness so agents see
the project's quality gate (bugs, vulnerabilities, code smells, coverage and
duplication on new code) before the change lands.

```bash
har env add-plugin sonarcloud            # --with-ci to include the GitHub workflow
```

## What this installs

| File | Purpose |
|------|---------|
| `.har/stages/code-quality.sh` | Stage runner — scans the session worktree and waits for the quality gate |
| `.har/stages/SONARCLOUD.md` | Adaptation guide: setup, branches, coverage, SonarQube Server |
| `sonar-project.properties` | Project settings scaffold (only when the repo has none) |
| `.github/workflows/sonarcloud.yml` | Optional CI workflow (`--with-ci`) — official `sonarqube-scan-action` recipe |

Full verify (`verify --full`) runs the stage. The gate status and new-code
issues land under `.har/artifacts/code-quality/`. The analysis lives on the
server, not in the files, so the stage has `"reuse": false`: a pipeline gate always
runs it, never "already passed on this tree".

## Requirements

- A SonarQube Cloud project with **Automatic Analysis turned off**
- `SONAR_TOKEN` exported in your shell (never in `.har/harness.env`)
- `sonar-scanner` on PATH, or Node.js (the stage falls back to `npx @sonar/scan`)

The scanner uploads the analyzed code to SonarQube Cloud. Branch analysis of
private projects needs a paid plan — see `.har/stages/SONARCLOUD.md`.

## Quick start after install

```bash
# edit sonar-project.properties: sonar.organization + sonar.projectKey
export SONAR_TOKEN=<token>
har env launch 1
./.har/stages/code-quality.sh 1
har env verify 1 --full
```
