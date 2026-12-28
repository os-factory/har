# SonarQube Code-Quality Stage (Cloud and Server)

The `code-quality` stage analyzes the agent's session worktree with [SonarQube
Cloud](https://sonarcloud.io) (formerly SonarCloud) or a self-hosted SonarQube
Server, and fails verification when the project's **quality gate** fails. Full
verify (`verify --full`) runs it once it is listed in the verify plan (the
`verify` line, or `verificationStages`).

Unlike the other security plugins, this stage is not offline: the scanner
**uploads the analyzed source code to SonarQube Cloud or your server**, and the quality gate is
computed there. Install it only for projects that already analyze on SonarQube
Cloud (or a SonarQube Server you run).

## Running

```bash
export SONAR_TOKEN=<token>        # once per shell
./.har/stages/code-quality.sh 1   # standalone
har env verify 1 --full           # as part of full verification
```

What runs, in the worktree:

```bash
sonar-scanner \
  -Dsonar.projectBaseDir=<work-dir> \
  -Dsonar.qualitygate.wait=true \
  -Dsonar.branch.name=<slot branch>
```

With no `sonar-scanner` on PATH the stage runs `npx @sonar/scan` instead, which
downloads the scanner engine and a Java runtime on first use (cached in `~/.sonar`).

**Maven and Gradle.** When the build carries the Sonar settings (`pom.xml` with
`sonar-maven-plugin` or `sonar.*` properties, or `build.gradle(.kts)` applying
`org.sonarqube`), the stage runs the build's own Sonar task, as CI does, and
reads the project key and server from the build:

```bash
./mvnw -B -ntp test-compile org.sonarsource.scanner.maven:sonar-maven-plugin:sonar   # or mvn
./gradlew --console=plain testClasses sonar                                          # or gradle
```

A Maven project with no `sonar-project.properties` runs the same way. A Gradle
build with no `testClasses` task (Android) runs `sonar` alone. Set
`HARNESS_SONAR_SCANNER` for anything else, for example a .NET project.

Artifacts land under `.har/artifacts/code-quality/` in the **main repo root**:

| File | Contents |
|------|----------|
| `quality-gate.json` | `api/qualitygates/project_status` for the analyzed branch, plus the dashboard URL |
| `issues.json` | Open issues on new code (`api/issues/search`, first 100) |
| `scan.log` | The scanner's own output |
| `scannerwork/` | Scanner working directory (`report-task.txt` with the task and dashboard URLs) |

The stage passes when the scanner exits `0` and the gate is not `ERROR`. The
JSON on stdout lists the failed gate conditions and up to 50 new-code issues
(rule, file, line, message), so the agent can fix them without opening the UI.

## One-time setup

1. **Project settings.** `sonar-project.properties` at the repo root needs
   `sonar.organization` and `sonar.projectKey` (SonarQube Cloud → project →
   *Information*). The plugin scaffolds one when the repo has none.
2. **Automatic Analysis off.** In SonarQube Cloud → project → *Administration →
   Analysis Method*, turn off Automatic Analysis. Scanner-based analysis is
   refused while it is on.
3. **Token.** Create a token with *Execute Analysis* on the project (a scoped
   organization token, or *My Account → Security*). Export it as `SONAR_TOKEN`
   in the shell that runs `har`. **Never** put it in `.har/harness.env` — that
   file is committed.

## Branches

Each slot works on its own git branch. By default the stage analyzes it as a
SonarQube Cloud **branch** (`sonar.branch.name=<slot branch>`), so agent runs
never overwrite the main branch's analysis, and the gate judges only the new
code on that branch. Short-lived branches are deleted by SonarQube Cloud after
the project's branch retention period.

Branch analysis on **private** projects needs a paid SonarQube Cloud plan. On
the free plan with a private project, the scan fails with a branch-analysis
error. Then pick one of:

- `HARNESS_SONAR_BRANCH=<name>` — always analyze into one fixed branch name
  (still needs branch support), or
- `HARNESS_SONAR_BRANCH=off` — no branch parameter, so every agent run
  **replaces the main branch's analysis**. Only do this on a scratch project
  dedicated to agents, never on the project your CI reports to.

## SonarQube Server

Set `HARNESS_SONAR_HOST_URL` in `.har/harness.env` to the server's URL. It
overrides any `sonar.host.url` in `sonar-project.properties`. A server has no
organizations, so the project key from `sonar-project.properties` or
`HARNESS_SONAR_PROJECT_KEY` is enough. Create the token on the server under
*My Account → Security*.

Branch analysis needs Developer Edition or above. On Community Build the scan
fails with a `sonar.branch.name` error, and the stage says so. Set
`HARNESS_SONAR_BRANCH=off` there, together with
`HARNESS_SONAR_PROJECT_KEY=<key>-agents`, so agent runs go to a project of their
own and never replace the analysis your CI reports to.

## Configuration

Set in `.har/harness.env` (non-secret values only):

| Variable | Default | Purpose |
|----------|---------|---------|
| `HARNESS_SONAR_ORGANIZATION` | from `sonar-project.properties` | `sonar.organization` |
| `HARNESS_SONAR_PROJECT_KEY` | from `sonar-project.properties` | `sonar.projectKey` |
| `HARNESS_SONAR_HOST_URL` | SonarQube Cloud | Server URL — set it to use **SonarQube Server** (self-hosted); then omit the organization |
| `HARNESS_SONAR_REGION` | empty (EU) | `us` for the US instance |
| `HARNESS_SONAR_BRANCH` | `auto` | `auto` (slot branch), `off`, or a literal branch name |
| `HARNESS_SONAR_QG_TIMEOUT` | `300` | Seconds to wait for SonarQube Cloud to compute the gate |
| `HARNESS_SONAR_SCANNER` | the build's Maven or Gradle Sonar task when it carries the Sonar settings, else `sonar-scanner`, else `npx --yes @sonar/scan@5` | Scanner command |

`SONAR_TOKEN` comes from the environment only.

## Adapting per repo

- **Scope.** Set `sonar.sources`, `sonar.tests` and `sonar.exclusions` in
  `sonar-project.properties` so generated code, `dist/` and vendored files are
  not analyzed. `.har/` is harness scaffolding — exclude it too
  (`sonar.exclusions=.har/**,…`).
- **Coverage.** The gate's coverage-on-new-code condition needs a coverage
  report. Generate it in an earlier stage (unit tests) and point the matching
  property at it, e.g. `sonar.javascript.lcov.reportPaths=coverage/lcov.info`.
  Without one, new code counts as 0% covered and the default gate fails.
- **Compiled languages.** Java/Kotlin need compiled classes
  (`sonar.java.binaries`), which the Maven and Gradle tasks above compile. C/C++
  need a compilation database: build first, then run the scanner.
- **Baseline.** If the gate fails on existing debt, keep `code-quality` out of
  `verificationStages` in `.har/stages.json` and run it by hand until the
  baseline is clean.
- The stage reads the API with `node`; it must be on PATH (true for
  HAR-provisioned Node slots — on other stacks, install it or adapt the summary).

## CI

The optional workflow `.github/workflows/sonarcloud.yml` (installed with
`--with-ci`) runs the official `SonarSource/sonarqube-scan-action` on pushes to
the default branch and on pull requests, with `sonar.qualitygate.wait=true` so
a failed gate fails the job. Add a `SONAR_TOKEN` repository secret. PR
decoration comes from the GitHub context — no extra parameters.

Division of labor: the local stage is the shift-left check on the agent's
branch; the CI run owns the main-branch analysis and the PR decoration that
reviewers and compliance tools see.
