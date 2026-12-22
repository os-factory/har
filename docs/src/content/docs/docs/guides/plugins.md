---
title: Plugins
description: Install framework-specific verification bundles that register stages in your harness — shipped with HAR or from path, npm, or git.
---

## Plugins vs stages vs profiles

| Concept | What it is | Command |
|---|---|---|
| **Profile** | Ordered runtime bundles composing a stack scaffold (`default`, `cli`, `ios`) | `har onboard --profile …` |
| **Stage** | Runtime operation in `.har/stages.json` | `har_run_stage`, `har env verify` |
| **Plugin** | Installable bundle that *registers* one or more stages **and adds them to verify** (the `verify` pipeline, or `verificationStages`) | `har env add-plugin …` |
| **Verification pipeline** | Installable *program* — stations plus a cumulative gate. Registers stages but **never** joins `verificationStages` | `har pipeline add …` |

Profiles are defined in `templates/profiles/<id>/profile.manifest.json` as an ordered
list of runtime bundles (shared kernel, PM2, Xcode, profile overlay). Core detects
capabilities from marker files (e.g. `ecosystem.agent.template.cjs` → PM2), not from
the profile name. See [Profiles](/docs/guides/profiles/).

Plugins compile down to generic stage kinds. Agents interact with the stage
registry — never with stack-specific MCP tools like `run_playwright`.

Profiles and plugins share one ledger file (`.har/plugins.json`): init records
`profile` + `bundles`; each `add-plugin` appends to `plugins[]`. They are still
different layers — profiles scaffold the environment; plugins add verification stages.
Verification pipelines keep their own ledger (`.har/lines.json`) for the same reason they
have their own command: installing one must not widen verification.

**Which one do I want?** Ask whether the check should run on every
`har env verify --full`. Yes → a plugin (this guide). No, it gates a *station*
of a program → a [verification pipeline](/docs/guides/verification-pipelines/), installed with
`har pipeline add`. Programs install with `har pipeline add`, not `add-plugin` —
`add-plugin` refuses a pipeline bundle and points you at the right command.

## Discovery and install

```bash
har env add-plugin --list
```

Bundled plugins are **discovered from disk**: every directory under the CLI’s
`templates/plugins/` that contains a valid `template.manifest.json` appears in
`--list`. There is no hardcoded allowlist in core — shipping a new plugin in a HAR
release is add-the-folder and publish.

You can also install from outside the CLI package:

```bash
har env add-plugin playwright                    # bundled id
har env add-plugin ./my-har-plugin               # local path
har env add-plugin @myorg/har-cypress            # npm package
har env add-plugin github:myorg/har-plugin-cypress  # git
```

Resolution order: path → git → bundled id → npm. The target must expose
`template.manifest.json`. Installs are recorded in `.har/plugins.json` (source,
stage ids, timestamp). `har env maintain` uses the ledger when present, otherwise
falls back to matching stage ids in `stages.json`.

Every successful install also writes `.har/ADAPT-PROMPT-<id>.md` — a structured
adaptation prompt for your coding agent (install dependencies with the repo's
real package manager, adapt the scaffolded files, prove the stage green via full
verify) — and offers to copy it to the clipboard, like `har onboard` does.
A `package.json` merge declares dependencies but does **not** install them; the
prompt leads with the install command.

## Detected at onboarding

`har onboard` does not ask which plugins you want. Each plugin says in its own
manifest how to tell that its tool is already in use, and onboarding adds the
plugins that match to the verify pipeline:

```text
Verification tools found in this repository; their stages join the verify pipeline:
  gitleaks    → secrets-scan  (found: .gitleaks.toml)
  playwright  → browser-e2e  (found: playwright.config.ts, @playwright/test in package.json)
Your own config and tests are kept: HAR only adds the stage under .har/.
```

A detected plugin installs only HAR's side: its `.har/` files and its stages.
Your config, tests, `package.json` and CI workflows stay as they are. Plugins the
harness already has are skipped. `--plugins a,b` names the plugins instead (each
with its full scaffold, as `add-plugin` does) and `--no-plugins` adds none.

The rule is the optional `detect` block in `template.manifest.json`. Any match counts:

```json
"detect": {
  "paths": ["playwright.config.ts", "playwright.config.js"],
  "packageDependencies": ["@playwright/test", "playwright"]
}
```

- `paths`: exact repo-relative files or directories (no globs).
- `packageDependencies`: names in the root `package.json` (`dependencies`,
  `devDependencies`, `peerDependencies`, `optionalDependencies`).
- `contents`: `{ "path", "pattern" }` pairs, matching when the repo-relative file's
  text matches the regex (multiline), such as an `.npmrc` that names a registry.

Detection only reads files; it never runs code. A plugin without `detect` (RocketSim
today) is never added on its own; install it with `har env add-plugin`.

## Multi-stage plugins

A plugin manifest may declare `stages: [...]` (preferred) or the legacy single
`stage` + `stageId` pair. All registered stage ids are written to the ledger.

## Playwright

```bash
har env add-plugin playwright
```

This adds:

- a `browser-e2e` test stage;
- Playwright configuration;
- frontend, API health, and accessibility smoke specs;
- artifact directories, plus a CI workflow when `--with-ci` is passed (CI files are skipped by default).

Adapt selectors and URLs after installation. Full verification runs the stage when
it is on the `verify` pipeline, or listed in `verificationStages` in a repository that still
has that list (the plugin adds it for you).

## Cypress

```bash
har env add-plugin cypress
```

This adds:

- a `cypress-e2e` test stage that runs [Cypress](https://docs.cypress.io) headlessly against the slot's app;
- `cypress.config.js` wired to the slot's `CYPRESS_BASE_URL` and `CYPRESS_API_URL`;
- homepage and API health smoke specs under `cypress/e2e/`;
- pinned `devDependencies` and `test:cypress` scripts merged into `package.json`;
- a GitHub Actions workflow using `cypress-io/github-action@v7` when `--with-ci` is passed (skipped by default).

`npm install` downloads the Cypress binary (Electron). On Linux, `npx cypress verify` reports any missing system libraries. Adapt selectors, the health path, and — for an existing suite — `specPattern`. Screenshots and the run log land under `.har/artifacts/cypress-e2e/`. See `.har/stages/CYPRESS.md` after install.

## Upgrading installed plugins

`har env maintain` compares **installed plugins** (from `.har/plugins.json` when
present, otherwise registered stage ids in `stages.json`) against the bundled
plugin templates shipped with your HAR version.

When plugin files drift:

1. Run `har env maintain`
2. Review `.har/maintain/plugins/<plugin-id>/` (templates, installed copies, diffs)
3. Merge the diffs into your repo **or** refresh everything with:

```bash
har env add-plugin playwright --force
```

Use `--force` only when you are OK overwriting plugin-owned paths listed in the
plugin manifest (config, stage scripts, scaffold specs, merged `package.json` keys).

## RocketSim

```bash
har env add-plugin rocketsim
```

This installs a `rocketsim-flows` runner, authoring guidance, and an example iOS
flow. RocketSim itself and a booted simulator are external requirements.

## Gitleaks

```bash
har env add-plugin gitleaks
```

This adds:

- a `secrets-scan` test stage that runs [Gitleaks](https://github.com/gitleaks/gitleaks)
  against the agent work dir (uncommitted changes included) and fails on findings;
- a root `.gitleaks.toml` extending the default ruleset with harness allowlists
  (skipped if the repo already has one);
- a CI workflow using the official `gitleaks/gitleaks-action` when `--with-ci`
  is passed (skipped by default).

The `gitleaks` binary is an external requirement (`brew install gitleaks` or a
[release binary](https://github.com/gitleaks/gitleaks/releases)) — the stage
fails fast with an install hint when it is missing. Reports land in
`.har/artifacts/secrets-scan/` with secret values redacted. Pass `git` as the
second stage argument to scan full history instead of the working tree.

The local stage keeps secrets from ever reaching your default branch; the CI
workflow is what produces org-level scanning evidence that compliance platforms
(Vanta, Drata, …) ingest via GitHub. See `.har/stages/GITLEAKS.md` after install
for allowlist and baseline tuning. The [TruffleHog](#trufflehog) section
says when to pick TruffleHog instead, or run both.

## Trivy

```bash
har env add-plugin trivy
```

This adds:

- a `vuln-scan` test stage — [Trivy](https://trivy.dev) scans the agent's
  worktree for known CVEs in dependency lockfiles and misconfigurations in
  Terraform, Dockerfiles, Kubernetes manifests, and other IaC (Trivy absorbed
  tfsec, so Terraform checks are included);
- a `.trivyignore` scaffold for documented suppressions;
- a CI workflow that uploads SARIF to GitHub code scanning when `--with-ci`
  is passed (skipped by default).

The `trivy` binary is an external requirement (`brew install trivy`); the stage
fails fast with an install hint when missing. The fail threshold defaults to
`HIGH,CRITICAL` — tune `HARNESS_TRIVY_SEVERITY` and `HARNESS_TRIVY_SCANNERS` in
`.har/harness.env`, and see `.har/stages/TRIVY.md` for adaptations (container
images, monorepo scoping).

The local stage is pre-merge shift-left; the CI workflow feeds GitHub code
scanning, the org-level evidence layer that compliance platforms such as Vanta
ingest. Keep both.

## OSV-Scanner

```bash
har env add-plugin osv-scanner
```

This adds a `dependency-scan` test stage that runs
[OSV-Scanner](https://github.com/google/osv-scanner) on every lockfile in the
agent work dir and checks it against the [OSV database](https://osv.dev). Every
finding fails it by default; set `HARNESS_OSV_SEVERITY` (`low`, `medium`, `high`
or `critical`, by CVSS score) in `.har/harness.env` to change the threshold, and
accept a vulnerability with a reason in the tool's own `osv-scanner.toml`. A repo
with no lockfile passes. It joins the `verify` line at `quick`, so it runs on
every verify. Onboarding adds it when the repo has an `osv-scanner.toml`.

The stage uses `osv-scanner` on PATH at the version in `HARNESS_OSV_VERSION`
(default 2.8.0) and otherwise runs the official `ghcr.io/google/osv-scanner`
Docker image at that version. It fails fast with an install hint when neither is
available. It sends package names and versions
to osv.dev, so it needs internet; `HARNESS_OSV_OFFLINE=1` matches against a
local copy of the database instead. Reports land in `.har/artifacts/dependency-scan/`.

OSV-Scanner and Trivy both check lockfiles. OSV-Scanner checks dependencies only,
on every verify, and fails on any finding, or with `HARNESS_OSV_BASE` on what the
branch adds like GitHub's dependency review, so
pick it when pull requests are gated by dependency review. Trivy runs on full
verify and also checks Terraform, Dockerfiles and Kubernetes manifests. See
`.har/stages/OSV-SCANNER.md` after install for accepting vulnerabilities,
offline mode and running both.

When the repo already runs OSV-Scanner in CI, the setup copies it. The scan
arguments go in `HARNESS_OSV_ARGS`, the release in `HARNESS_OSV_VERSION`, and
`HARNESS_OSV_BASE` makes the stage fail only on vulnerabilities the branch adds,
as OSV-Scanner's workflow for pull requests does.

## Hadolint

```bash
har env add-plugin hadolint
```

This adds:

- a `dockerfile-lint` test stage that runs [Hadolint](https://github.com/hadolint/hadolint)
  on every Dockerfile and Containerfile in the agent work dir (new files included)
  and fails on findings at or above the failure threshold. It joins the `verify`
  line at `quick`, so it runs on every verify;
- a root `.hadolint.yaml` that fails on warnings and errors (skipped if the repo
  already has one);
- a CI workflow using the official `hadolint/hadolint-action` when `--with-ci`
  is passed (skipped by default).

The stage uses `hadolint` on PATH (a
[release binary](https://github.com/hadolint/hadolint/releases)) and otherwise runs
the official `hadolint/hadolint` Docker image, so a running Docker daemon is
enough. It fails fast with an install hint when neither is available. Reports land in `.har/artifacts/dockerfile-lint/`. See
`.har/stages/HADOLINT.md` after install for ignoring rules and setting the threshold.

## ShellCheck

```bash
har env add-plugin shellcheck
```

This adds a `shell-lint` test stage that runs
[ShellCheck](https://github.com/koalaman/shellcheck) on every shell script in the
agent work dir (new files included, and extensionless scripts found by their
shebang). Findings at warning or above fail it; set `HARNESS_SHELLCHECK_SEVERITY`
in `.har/harness.env` to change the threshold. It joins the `verify` line at
`quick`, so it runs on every verify.

The stage uses `shellcheck` on PATH (`brew install shellcheck`, `apt-get install
shellcheck`) and otherwise runs the official `koalaman/shellcheck` Docker image.
It fails fast with an install hint when neither is available. Each file gets at
most 1 GB of memory, four at a time; a file that needs more fails the stage and
is named in the error. Reports land in `.har/artifacts/shell-lint/`. See
`.har/stages/SHELLCHECK.md` after install for disabling rules in `.shellcheckrc`
and checking very large scripts. To match a repo's CI, set
`HARNESS_SHELLCHECK_VERSION`, `HARNESS_SHELLCHECK_PATHS` (git pathspecs) and
`HARNESS_SHELLCHECK_ARGS` (extra ShellCheck options).

## Semgrep

```bash
har env add-plugin semgrep
```

This adds:

- a `sast` test stage that scans the session worktree with Semgrep;
- an adaptation guide (`.har/stages/SEMGREP.md`) covering rulesets and noise tuning;
- a CI workflow running the official `semgrep ci` recipe when `--with-ci` is passed (skipped by default).

The `semgrep` CLI itself is an external requirement (`pipx install semgrep`).
Reports (JSON + SARIF) land under `.har/artifacts/sast/`. Pin rulesets with
`HARNESS_SEMGREP_CONFIG` in `.har/harness.env` (default `auto`).

The local stage is the shift-left layer — findings block agents before merge.
For compliance evidence (e.g. Vanta's native Semgrep integration), set the
`SEMGREP_APP_TOKEN` secret so the CI workflow publishes to the Semgrep AppSec
Platform. Local runs are invisible to compliance platforms by design.

## CodeQL

```bash
har env add-plugin codeql
```

This adds a `code-scan` test stage that runs
[CodeQL](https://codeql.github.com/) on the agent work dir. It detects the
languages from the files in the work dir, builds a CodeQL database for them and
runs the standard security suite (`code-scanning`, the one GitHub's default
setup uses). Findings at high severity or above fail it; set
`HARNESS_CODEQL_SEVERITY` in `.har/harness.env` to change the threshold. Building
the database takes minutes, so it joins the `verify` line at `full`.

The CodeQL CLI is free for open-source code. Scanning private code needs a
GitHub Advanced Security licence. Compiled languages (Go, Java, C#, C/C++,
Swift) need a working build to create the database.

The stage uses `codeql` on PATH at `HARNESS_CODEQL_VERSION` (2.27.7 by default),
and otherwise downloads that CodeQL bundle (about 1 GB) once into
`~/.cache/har/codeql`, checking its SHA-256. There is no official CodeQL Docker
image. CodeQL gets 4 GB of memory and 2 threads by default
(`HARNESS_CODEQL_MEMORY_MB`, `HARNESS_CODEQL_THREADS`). Reports (SARIF, one per
language) land in `.har/artifacts/code-scan/`. Accept known findings in
`.github/codeql/codeql-config.yml`, the same file GitHub code scanning reads.

When the repo already runs CodeQL in CI, the stage is set up to match it: its
languages, config, CodeQL version and threshold. Pull request checks count only
new alerts in changed code, and `HARNESS_CODEQL_BASE=origin/main` does the same.
`.har/stages/CODEQL.md` lists each setting.
See `.har/stages/CODEQL.md` after install.

## SonarQube Cloud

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

## Wiz

```bash
har env add-plugin wiz
```

This adds:

- a `wiz-scan` test stage that runs the [Wiz CLI](https://www.wiz.io/lp/wiz-cli)
  (`wizcli scan dir`) on the session worktree and passes or fails on the team's
  Wiz policies, the same verdict CI gets from Wiz. It joins the `verify` pipeline
  at `full`;
- an adaptation guide (`.har/stages/WIZ.md`) covering the login, publishing and
  copying a CI setup.

The stage needs a Wiz tenant. Every scan logs in to Wiz first, with a Wiz
service account (`WIZ_CLIENT_ID` and `WIZ_CLIENT_SECRET` in the environment,
never in `.har/harness.env`) or the person's own login
(`HARNESS_WIZ_DEVICE_CODE=1`). Policies, their BLOCK or AUDIT enforcement and
ignore rules come from Wiz, so the security team keeps control of the gate.

The stage scans a copy of the files git sees in the worktree, the same files a
CI checkout holds, so installed dependencies and HAR's artifacts stay out. It
uses `wizcli` at `HARNESS_WIZ_VERSION` (1.89.0 by default) from PATH, or
downloads that release once into `~/.cache/har/wizcli` and checks its SHA-256.
Results stay off the Wiz portal unless `HARNESS_WIZ_PUBLISH=1`. The verdict,
the failed policies and the finding counts land in
`.har/artifacts/wiz-scan/`. `har onboard` adds it when the repository has a
`.wiz` configuration file.

## Snyk

```bash
har env add-plugin snyk
```

This adds:

- a `snyk-scan` test stage that runs the [Snyk CLI](https://docs.snyk.io/developer-tools/snyk-cli)
  on the session worktree with the Snyk products the repo's CI runs (Open Source
  by default, Code and IaC when set) and fails when Snyk reports issues at or
  above the repo's severity threshold. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/SNYK.md`) covering the login, the test limits
  and copying a CI setup.

The stage needs a Snyk account. Every scan logs in to Snyk, with a token
(`SNYK_TOKEN` in the environment, never in `.har/harness.env`) or the person's
own login from a one-time `snyk auth`. Ignores come from the repo's `.snyk`
policy file and the Snyk organization.

Each scan sends the dependency list, source files or IaC files to Snyk for
analysis and counts against the Snyk plan's monthly test limits. The stage uses
`snyk` at `HARNESS_SNYK_VERSION` (1.1310.0 by default) from PATH, or downloads
that release once into `~/.cache/har/snyk` and checks its SHA-256. Each
product's JSON result and the CLI log land in `.har/artifacts/snyk-scan/`.
`har onboard` adds it when the repository has a `.snyk` policy file.

## gosec

```bash
har env add-plugin gosec
```

This adds:

- a `go-sast` test stage that runs [gosec](https://github.com/securego/gosec)
  on the Go packages in the session worktree and fails when gosec reports an
  issue or can't load a package. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/GOSEC.md`) covering thresholds, `#nosec`,
  and copying the repo's gosec CI setup into `HARNESS_GOSEC_*` settings.

The stage needs Go installed, since gosec type-checks the packages, and the
module's dependencies, which `har env launch` downloads. It uses `gosec` at
`HARNESS_GOSEC_VERSION` (2.30.0 by default) from PATH, or downloads that
release once into `~/.cache/har/gosec` and checks it against the release's
published checksums. The JSON report and the gosec log land in
`.har/artifacts/go-sast/`. `har onboard` adds it when the repository has a
`.gosec.json` config.

## Knip

```bash
har env add-plugin knip
```

This adds:

- an `unused-code` test stage that runs [Knip](https://knip.dev) on the
  JavaScript or TypeScript project in the session worktree with the options the
  repo's CI passes, and fails when Knip reports unused files, exports or
  dependencies, unlisted dependencies, unresolved imports or any other issue
  type CI checks. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/KNIP.md`) covering the install it needs and
  copying a CI setup.

The stage runs the repo's own Knip from `node_modules`, the version its lockfile
pins. A repository with no knip devDependency gets `knip@HARNESS_KNIP_VERSION`
(6.57.0 by default) installed once into `~/.cache/har/knip`, and its
`package.json` and lockfile stay as they are. Knip reads the installed
dependencies and the tool configs that import them, so the stage fails with
that reason when they are not installed. Knip's JSON report and text log land
in `.har/artifacts/unused-code/`. `har onboard` adds it when the repository has
a Knip config file or `knip` in its root `package.json`.

## Cloudsmith

```bash
har env add-plugin cloudsmith
```

This adds:

- a `package-policy` test stage that works with [Cloudsmith](https://cloudsmith.com).
  It requests every package in the npm lockfile through the team's Cloudsmith
  repository, the way CI's `npm ci` does, and fails naming each package a deny
  policy blocks, a vulnerability policy quarantines, or the repository lacks.
  It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/CLOUDSMITH.md`) covering the API key, the
  scan wait and copying a CI setup.

The stage needs a Cloudsmith API key that can read the repository
(`CLOUDSMITH_API_KEY` in the environment, never in `.har/harness.env`, or the
Cloudsmith CLI's `credentials.ini`). The repository comes from the `.npmrc`
`registry=` line or `HARNESS_CLOUDSMITH_REPO`. Cloudsmith quarantines a newly
cached package after its security scan, so the stage waits for that scan, up to
`HARNESS_CLOUDSMITH_SCAN_WAIT` seconds (180 by default). It reads npm lockfiles
(`package-lock.json`, `npm-shrinkwrap.json`). Each package's result lands in
`.har/artifacts/package-policy/report.json`. `har onboard` adds it when the
repository's `.npmrc` sets `registry=https://npm.cloudsmith.io/...`.

## OWASP ZAP

```bash
har env add-plugin zap
```

This adds:

- a `dast` test stage that runs the [OWASP ZAP](https://www.zaproxy.org/) baseline
  scan against the slot's running app. ZAP spiders the app for a minute and checks
  every response passively (headers, cookies, error pages, information leaks). It
  sends no attack payloads, but it submits the app's forms, so it changes the
  slot's data. It joins the `verify` pipeline at `full`;
- a `.zap/rules.tsv` that fails the stage on stack traces and debug errors,
  sensitive data in URLs, PII and known-malicious script hosts, and reports every
  other rule as a warning (skipped if the repo already has one).

ZAP's default crawler does not run JavaScript. For single-page apps set
`ZAP_AJAX=1` in `.har/harness.env` to crawl with a headless browser (slower); the
stage warns when it detects such an app without it. The browser crawler also
clicks buttons.

The stage runs the official `ghcr.io/zaproxy/zaproxy` image, so it needs Docker
running. It scans `ZAP_TARGET` when set, otherwise the first slot port that
answers (`FE_PORT`, then `API_PORT`), and fails with a clear error when no app is
up. On Linux, ZAP shares the host network, so the stage chooses a free proxy
port and retries once if that port is taken before ZAP binds it. If ZAP exits
while starting, the stage reports the error immediately. `ZAP_TARGET` must be on this machine (`localhost`, `127.0.0.1` or `[::1]`):
the stage refuses any other host, so it never crawls a shared environment. ZAP runs with `-silent`, so it makes no update or add-on calls. Reports land in
`.har/artifacts/dast/`. See `.har/stages/ZAP.md` after install for choosing which
rules fail.

## zizmor

```bash
har env add-plugin zizmor
```

This adds an `actions-security` test stage that runs
[zizmor](https://github.com/zizmorcore/zizmor) on every GitHub Actions workflow
and composite action in the agent work dir. It catches template injection,
actions not pinned to a commit, credentials persisted by `actions/checkout`,
over-broad permissions and dangerous triggers. zizmor runs offline by default, so
the stage needs no GitHub token. Every finding fails it by default; set
`HARNESS_ZIZMOR_SEVERITY` in `.har/harness.env` to raise the threshold, and accept
known findings in `zizmor.yml`. It joins the `verify` line at `quick`, so it runs
on every verify. A repo without workflows passes, and a workflow zizmor can't read
fails the stage. When the repo already runs zizmor in CI, copy its setup with
`HARNESS_ZIZMOR_VERSION`, `HARNESS_ZIZMOR_PATHS`, `HARNESS_ZIZMOR_ARGS` and
`HARNESS_ZIZMOR_SEVERITY`. `HARNESS_ZIZMOR_ONLINE=1` adds zizmor's online audits
with your GitHub token, and the agent asks you before turning it on.

The stage uses `zizmor` on PATH (`brew install zizmor`, `pipx install zizmor`)
and otherwise runs the official `ghcr.io/zizmorcore/zizmor` Docker image. It
fails fast with an install hint when neither is available. Reports land in
`.har/artifacts/actions-security/`. See `.har/stages/ZIZMOR.md` after install for
ignoring findings and disabling audits.

## Nuclei

```bash
har env add-plugin nuclei
```

This adds:

- a `nuclei-scan` test stage that runs [Nuclei](https://github.com/projectdiscovery/nuclei)
  templates against the slot's running app: exposed files (`.env`, `.git/config`,
  backups, logs), debug pages and other misconfigurations. The requests are real,
  so it only scans an app on this machine. It joins the `verify` line at `full`;
- a `.nuclei/config.yaml` (Nuclei's own flags file) that picks the templates and
  lists accepted findings under `exclude-matchers` (skipped if the repo already
  has one).

Templates come from a pinned
[nuclei-templates](https://github.com/projectdiscovery/nuclei-templates) release
(`HARNESS_NUCLEI_TEMPLATES_VERSION`, default `v10.5.4`), downloaded once to
`~/.cache/har/nuclei-templates/`, so a scan gives the same result until you move
the pin. Every result records the template and engine versions. Findings at or
above `HARNESS_NUCLEI_SEVERITY` (default `medium`) fail the stage; lower ones are reported.

The stage uses `nuclei` on PATH at `HARNESS_NUCLEI_VERSION` (default `3.11.1`)
and otherwise runs that release's official `projectdiscovery/nuclei` Docker
image, with 2 GB of memory (`HARNESS_NUCLEI_MEMORY_MB`) and 2 CPUs. It scans `HARNESS_NUCLEI_TARGET` when set,
otherwise the first slot port that answers (`FE_PORT`, then `API_PORT`), and
refuses any host that is not `localhost`, `127.0.0.1` or `[::1]`. Nuclei runs
with no interactsh callbacks, no redirects and no update checks. Reports land in
`.har/artifacts/nuclei-scan/`. See `.har/stages/NUCLEI.md` after install for
choosing templates and accepting findings.

When the repo already runs Nuclei in CI, the stage is set up to match it: its
Nuclei version, config file (`HARNESS_NUCLEI_CONFIG`), template flags
(`HARNESS_NUCLEI_ARGS`) and whether findings block
(`HARNESS_NUCLEI_REPORT_ONLY`). Interactsh callbacks stay off unless the
person turns them on at setup (`HARNESS_NUCLEI_ONLINE=1`).

## Bandit

```bash
har env add-plugin bandit
```

This adds a `python-sast` test stage that runs
[Bandit](https://github.com/PyCQA/bandit) on the Python files in the agent work
dir (new files included, `.gitignore` respected). A finding fails it when its
severity and confidence both reach medium; set `HARNESS_BANDIT_SEVERITY` and
`HARNESS_BANDIT_CONFIDENCE` in `.har/harness.env` to change the thresholds.
Accept known findings with `# nosec B<id>` on the line, or with `skips` and
`exclude_dirs` in `.bandit`, `bandit.yaml` or `[tool.bandit]` in `pyproject.toml`.
When the repo already runs Bandit in CI, copy its setup.
`HARNESS_BANDIT_PATHS` takes the folders CI scans, `HARNESS_BANDIT_CONFIG` and
`HARNESS_BANDIT_ARGS` its config file and options, and `HARNESS_BANDIT_VERSION`
and `HARNESS_BANDIT_PYTHON` the Bandit and Python versions. A file Bandit can't
check fails the stage. A repository with no Python passes. It joins the `verify` line at `quick`, so it
runs on every verify.

The stage uses `bandit` on PATH at the version set (`pipx install bandit==1.9.4`)
and otherwise installs that Bandit once into `~/.cache/har/bandit` and runs it in
the official `python:3.14-slim` Docker image (`HARNESS_BANDIT_PYTHON` picks
another). It fails fast with an install hint when neither
is available. Reports land in `.har/artifacts/python-sast/`.

Bandit overlaps with the Python rules of the Semgrep plugin. Pick Bandit for a
Python repository that wants a small offline check with no account or rule
downloads, and Semgrep for several languages, custom rules or taint rules. See
`.har/stages/BANDIT.md` after install for both.

## Brakeman

```bash
har env add-plugin brakeman
```

This adds a `rails-sast` test stage that runs
[Brakeman](https://brakemanscanner.org) on the Rails app in the agent work dir,
for SQL injection, cross-site scripting, command injection, unsafe redirects,
mass assignment and Rails versions with known vulnerabilities. Brakeman's own
exit code decides pass or fail, so the app's `config/brakeman.yml`, its
`config/brakeman.ignore` (accepted warnings) and the CI's options count as they
do in CI. When the repo already runs Brakeman in CI, copy its setup.
`HARNESS_BRAKEMAN_PATHS` takes the app folders CI scans (`brakeman -p core`),
`HARNESS_BRAKEMAN_ARGS` its options (`-w2`, `--ensure-ignore-notes`,
`--no-exit-on-warn` and the like), and `HARNESS_BRAKEMAN_REPORT_ONLY=1` a step
that can't fail. A file Brakeman can't parse fails the stage. It joins the
`verify` line at `full`.

The stage runs the Brakeman version the app's `Gemfile.lock` pins
(`HARNESS_BRAKEMAN_VERSION` sets another): the repo's `bin/brakeman` or a
`brakeman` on PATH at that version, and otherwise that Brakeman installed once
into `~/.cache/har/brakeman` and run in the official `ruby:3.4-slim` Docker image
(`HARNESS_BRAKEMAN_RUBY` picks another). It fails fast with an install hint when
neither is available. Reports land in `.har/artifacts/rails-sast/`. See
`.har/stages/BRAKEMAN.md` after install.

## OpenGrep

```bash
har env add-plugin opengrep
```

This adds an `opengrep-scan` test stage that runs
[OpenGrep](https://github.com/opengrep/opengrep), the open-source fork of
Semgrep's engine, on the agent work dir with the repo's own rules.
`HARNESS_OPENGREP_CONFIG` takes the `--config` values the repo's CI passes, such
as a rules folder in the repo. A rules repo CI checks out at a pinned ref is
copied with `HARNESS_OPENGREP_RULES_REPO` and `HARNESS_OPENGREP_RULES_PATH`, and
the stage links it at CI's folder during the scan so rule IDs and `nosemgrep`
comments match. OpenGrep's exit code with `--error` decides pass or fail, so
`nosemgrep` comments, `.semgrepignore` and the CI's options count as they do in
CI. `HARNESS_OPENGREP_PATHS` takes the folders CI scans, `HARNESS_OPENGREP_ARGS`
its options (`--exclude`, `--severity`, `--exclude-rule` and the like), and
`HARNESS_OPENGREP_REPORT_ONLY=1` a step with no `--error`. It joins the `verify`
line at `full`.

The stage runs the release `HARNESS_OPENGREP_VERSION` names (default 2.2.0), an
`opengrep` on PATH or at `HARNESS_OPENGREP_BIN` when it is that version, and
otherwise that release downloaded once into `~/.cache/har/opengrep` and checked
against the SHA-256 GitHub records for it (`HARNESS_OPENGREP_SHA256` pins
another). Reports land in `.har/artifacts/opengrep-scan/`. See
`.har/stages/OPENGREP.md` after install.

## Checkov

```bash
har env add-plugin checkov
```

This adds an `iac-scan` test stage that runs
[Checkov](https://github.com/bridgecrewio/checkov) on the agent work dir and
fails on misconfigured Terraform, CloudFormation, Kubernetes manifests, Helm
charts, Dockerfiles and GitHub Actions workflows. It runs offline: no Prisma
Cloud or Bridgecrew API key, no update check, no remote modules or chart
dependencies. Without an API key Checkov has no severities, so every failed check
fails the stage; accept known findings with `#checkov:skip=<id>:<reason>`
comments or with `skip-check`, `soft-fail-on` or a baseline in `.checkov.yaml`.
When the repo already runs Checkov in CI, copy its setup.
`HARNESS_CHECKOV_DIRECTORY`, `HARNESS_CHECKOV_CONFIG` and
`HARNESS_CHECKOV_FRAMEWORKS` take what CI scans, `HARNESS_CHECKOV_ARGS` its other
options and `HARNESS_CHECKOV_VERSION` its Checkov release. A file, Helm chart or
kustomization Checkov did not scan fails the stage. It joins the `verify` line at
`quick`, so it runs on every verify. A repo without infrastructure files passes.

The stage uses `checkov` on PATH at the version set (`pipx install
checkov==3.4.15`) and otherwise runs the official `bridgecrew/checkov` Docker
image at that version with no network. It fails fast with an install hint when
neither is available.
Reports land in `.har/artifacts/iac-scan/`. Trivy's `vuln-scan` stage also finds
IaC misconfigurations: pick Checkov when infrastructure code is a main part of
the repo, Trivy when you mainly want dependency CVEs. See
`.har/stages/CHECKOV.md` after install for both.

## Grype

```bash
har env add-plugin grype
```

This adds a `grype-scan` test stage that runs
[Grype](https://github.com/anchore/grype) on the agent work dir and fails on
dependencies with known vulnerabilities, from lockfiles and installed packages
(`node_modules`, site-packages, jars). High and critical findings fail it; set
`HARNESS_GRYPE_SEVERITY` in `.har/harness.env` to change the threshold. Accept a
known finding with an ignore rule and a reason in `.grype.yaml`. It joins the
`verify` line at `quick`, so it runs on every verify.

The stage uses `grype` on PATH at the version in `HARNESS_GRYPE_VERSION`
(default 0.122.1) and otherwise runs the official `anchore/grype` Docker image
at that version. It fails fast with an install hint when neither is available. Grype's vulnerability database (about 240 MB to download,
4 GB on disk) lives in `~/.cache/har/grype`, shared by every slot, and is
refreshed when a newer build is out; the result records its build date. Reports
land in `.har/artifacts/grype-scan/`. `har onboard` adds it when the
repository has a `.grype.yaml`.

Grype or [Trivy](#trivy): both scan dependencies. Grype runs on every verify and
needs only Docker; Trivy runs on `verify --full`, needs the `trivy` binary and
also checks infrastructure as code. See `.har/stages/GRYPE.md` after install.

When the repo already runs Grype in CI, the setup copies it. The release goes in
`HARNESS_GRYPE_VERSION`, the threshold in `HARNESS_GRYPE_SEVERITY` (the
`anchore/scan-action` default is `medium`), the folder in `HARNESS_GRYPE_PATH`
and options such as `--only-fixed` in `HARNESS_GRYPE_ARGS`.

## TruffleHog

```bash
har env add-plugin trufflehog
```

This adds a `secrets-trufflehog` test stage that runs
[TruffleHog](https://github.com/trufflesecurity/trufflehog) on the files in the
agent work dir (new files included, `.gitignore` respected) and fails on any
secret it finds. It joins the `verify` line at `quick`, so it runs on every
verify.

The scan is offline by default. TruffleHog can also check each found secret
with the service it belongs to, so you learn which leaks are live. Set
`HARNESS_TRUFFLEHOG_VERIFY=1` in `.har/harness.env` to turn that on. Each secret
then goes to its provider's API (a GitHub token to `api.github.com`, for
example), and URLs and connection strings with embedded credentials are tried
against the host they name, which can be an internal server. The Verification
section of `.har/stages/TRUFFLEHOG.md` lists exactly what is sent.

Accept a known finding with a `trufflehog:ignore` comment on its line, or list
path regexes in `.trufflehog-exclude-paths`. `HARNESS_TRUFFLEHOG_RESULTS`
picks which results fail (`verified,unknown` fails only on live or unchecked
secrets once verification is on). When the repo already runs TruffleHog in CI,
copy its setup. `HARNESS_TRUFFLEHOG_SINCE=origin/main` scans the commits since that
branch plus uncommitted changes, like the TruffleHog GitHub Action on a pull
request. `HARNESS_TRUFFLEHOG_VERSION` and `HARNESS_TRUFFLEHOG_ARGS` take the
action's `version` and `extra_args`. The agent asks you before turning
verification on. A file TruffleHog can't read fails the stage.

The stage uses `trufflehog` on PATH (`brew install trufflehog`) and otherwise
runs the official `trufflesecurity/trufflehog` Docker image, with no network
while verification is off. It fails fast with an install hint when neither is
available. Reports land in `.har/artifacts/secrets-trufflehog/` without secret
values.

Gitleaks and TruffleHog can run side by side. Pick Gitleaks for a small, fully
offline regex gate with fine-grained rules, baselines and a history scan. Pick
TruffleHog for its 800+ provider detectors, decoding of base64 and other
encodings, and live verification.

## actionlint

```bash
har env add-plugin actionlint
```

This adds a `workflow-lint` test stage that runs
[actionlint](https://github.com/rhysd/actionlint) on the GitHub Actions workflows
in the agent work dir. It catches workflow syntax errors, type errors in
expressions, unknown runner labels, wrong action inputs and bad cron or glob
patterns, and fails on any problem actionlint reports. It joins the `verify` line
at `quick`, so it runs on every verify. A repo without workflow files passes with
nothing to check. Known problems are accepted in `.github/actionlint.yaml`, which
actionlint reads itself, or with `HARNESS_ACTIONLINT_IGNORE`.

actionlint checks `run:` scripts with ShellCheck and pyflakes only when they are
installed. The stage reports whether each one ran, and
`HARNESS_ACTIONLINT_REQUIRE=shellcheck` fails it when ShellCheck is missing, which
keeps local runs in step with CI on GitHub's ubuntu runners, where ShellCheck is
preinstalled. When the repo already runs actionlint in CI, copy its version,
config file, ignore patterns, files and failure mode with the
`HARNESS_ACTIONLINT_*` settings.

The stage uses `actionlint` at `HARNESS_ACTIONLINT_VERSION` (1.7.12 by default)
from PATH, or downloads that release once from GitHub into
`~/.cache/har/actionlint` and checks its SHA-256. It runs offline and needs no
token. Reports land in `.har/artifacts/workflow-lint/`. `har onboard` adds it
when the repository has a `.github/actionlint.yaml` or `.github/actionlint.yml`.
See `.har/stages/ACTIONLINT.md` after install for the full CI mapping.

## axe

```bash
har env add-plugin axe
```

This adds:

- an `a11y` test stage that runs [axe-core](https://github.com/dequelabs/axe-core)
  on pages of the slot's running app in a headless browser and fails on
  violations at or above the repo's impact threshold (any violation by default,
  like `axe --exit`). It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/AXE.md`) covering the pages to scan, the
  settings and copying a CI setup from `@axe-core/cli` or pa11y-ci.

The stage reads the slot's app URL the way the ZAP stage does
(`HARNESS_AXE_TARGET`, else the first slot port that answers) and only scans an
app on this machine. `HARNESS_AXE_*` settings copy the repo's CI setup, with
its pages or sitemap, axe tags, rules, disabled rules, include and exclude
selectors, load delay, axe-core version, impact threshold and report-only mode.

It runs axe-core through `@axe-core/playwright` with Playwright's Chromium, so the
browser always matches its driver. On first use it installs axe-core 4.14.1 (or
`HARNESS_AXE_VERSION`), `@axe-core/playwright` and `playwright-core` into
`~/.cache/har/axe`, and Playwright's Chromium into `~/.cache/har/axe/browsers`.
The repo's `package.json` stays untouched. axe's JSON result per page and the
scan log land in `.har/artifacts/a11y/`. `har onboard` adds it when the
repository's `package.json` lists `@axe-core/cli`.

## Lighthouse CI

```bash
har env add-plugin lighthouse
```

This adds:

- a `web-audit` test stage that runs [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci)
  (`lhci collect`, `lhci assert`, `lhci upload`) against the slot's running app
  with the repo's own `lighthouserc` file, and fails when an error-level
  assertion fails. It joins the `verify` pipeline at `full`;
- an adaptation guide (`.har/stages/LIGHTHOUSE.md`) covering how to copy a CI
  setup (`lhci autorun` or `treosh/lighthouse-ci-action`) and how far laptop
  performance scores can be compared with CI.

The stage maps the URLs in the config onto the slot's app, replaces the server
CI starts (`startServerCommand`, `staticDistDir`) with that app, and writes
every report to `.har/artifacts/web-audit/reports/` with lhci's filesystem
target. Reports leave the machine only when `HARNESS_LHCI_UPLOAD` names another
target. Without a config it asserts `lighthouse:recommended`, as `lhci autorun`
does.

It needs Node.js and npm, which install `@lhci/cli` at `HARNESS_LHCI_VERSION`
(0.18.0 by default) once into `~/.cache/har/lhci/`, and Chrome or Chromium.
`har onboard` adds it when the repository has a `lighthouserc` file or
`@lhci/cli` in its `package.json`.

## Ticket review

```bash
har env add-plugin ticket-review
```

This adds a `ticket-review` custom stage (tier `full`). It checks a change
against the acceptance criteria of the ticket bound to the slot and writes the
result as verify evidence. HAR never calls a model: the coding agent
already in the session does the judgment, and the stage records and checks it.

1. **Bind a ticket** at launch (`--work-url`) or later (`har env work-bind`).
   HAR exports `HAR_WORK_URL`, `HAR_WORK_SOURCE` and `HAR_WORK_TITLE` to stages.
2. **Get the criteria.** `har env launch` reminds the agent to run
   `har env run-stage <slot> ticket-review` first.
   - The agent reads the ticket. If it states criteria, under any heading or
     as a list, the agent copies them word for word. If not, it drafts
     testable criteria.
   - The stage checks that criteria marked as from the ticket are in it.
     Anything else counts as drafted by the agent.
   - GitHub issues are read with `gh`. For Linear, Jira and other trackers, the
     agent saves the ticket text with its own connector.
3. **Confirmation** of agent-drafted criteria is set by `TICKET_REVIEW_CONFIRM`:
   `ask` (default: show them to the user, don't wait), `none`, or `required`
   (verify fails until the user confirms). Criteria are locked when first set;
   later edits, and criteria set after coding started, show in the report.
4. **Assess.** The agent records a result (`met`, `partial`, `not_met`,
   `not_verifiable`), a short title and evidence for each criterion. The stage
   checks the evidence: files changed in the session, tests that exist, stages
   that passed, and evidence edited after the assessment.
5. **Report.** `har env verify <slot> --full` writes `report.md`, a table of AC,
   title, result and the reason for any gap.
   `report.json` keeps the detail and travels with the other verify evidence.
   A copy of the stage's files stays in the main checkout, under
   `.har/artifacts/ticket-review/<work id>/`, after the slot is torn down.

With no ticket bound, the stage skips and passes. Gaps are warnings by default.
`TICKET_REVIEW_STRICT=1` in `.har/harness.env` makes them fail verify.

The plugin only produces evidence. It never opens, edits or comments on a PR,
and it doesn't tell the agent to. To have the table on your PRs, say so in your
own `AGENTS.md` (for example: "When you open a PR, add
`.har/artifacts/ticket-review/report.md` to its description").

## Qodo

```bash
har env add-plugin qodo
```

This adds a `local-review` test stage (tier `full`) that runs
[`qodo review`](https://docs.qodo.ai/agentic-toolbox/agentic-toolbox-codebase-review-skill)
on the session worktree and fails when an open finding is `action_required`.

The Qodo Agentic Toolbox CLI 2.0.0 or newer is an external requirement
(`curl -fsSL https://get.qodo.ai | sh`, then `qodo login`). Node.js 20 or newer.
`har onboard` adds the plugin when the repository already has a `.qodo` directory.

`qodo review` sends the local diff, and `.qodo/session-context.json` when that
file exists, to Qodo's review engine. It is not an offline check.
`HARNESS_QODO_SKIP=1` in `.har/harness.env` passes the stage without sending
the diff. A clean worktree (nothing outside `.har/` and `.qodo/` changed
against the base) passes without calling Qodo.

The raw result lands in `.har/artifacts/local-review/review.json`. Severities,
the comparison base and the effort (`auto`, `fast`, `deep`) are covered in
`.har/stages/QODO.md`. The stage sets `"reuse": false`: the review engine lives
outside the git tree, so a line gate runs it every time.

## CodeRabbit code review

```bash
har env add-plugin coderabbit
```

This adds a `code-review` test stage (tier `full`) that runs a
[CodeRabbit CLI](https://docs.coderabbit.ai/cli) review of the slot's diff on
every `har env verify --full`:

```bash
coderabbit review --agent --base-commit <slot base> --include-untracked
```

The review covers everything since the slot's base commit, uncommitted and new
files included. The stage fails when the CLI is missing or not signed in (it
checks `coderabbit auth status` first, so it never waits on a browser login),
when the review is incomplete (an error, a sign-in or payment prompt, no
`complete` event, a failed outcome, unreviewed files or the time limit), or
when a finding at or above `HARNESS_CODERABBIT_GATE` (default `major`) is not declined
with a reason in `.har/artifacts/code-review/declined.json`. It writes
`review.ndjson`, `findings.json` and `report.md` in the work dir. With no
changes in the session it skips and passes without calling CodeRabbit.

Install the CLI with `curl -fsSL https://cli.coderabbit.ai/install.sh | sh` (or
`brew install coderabbit`) and sign in with `coderabbit auth login`, or save an
Agentic API key with `coderabbit auth login --api-key <key>`. To review without
a saved sign-in (CI, fresh machines), export `CODERABBIT_API_KEY`: the stage
passes it to `coderabbit review --api-key` and masks it in its output. EU
accounts also set `HARNESS_CODERABBIT_REGION=eu` in `.har/harness.env`, where
`HARNESS_CODERABBIT_GATE`, `HARNESS_CODERABBIT_TIMEOUT_MS` and
`HARNESS_CODERABBIT_BIN` go too. Each run uploads the diff to
CodeRabbit, where a model reviews it, and uses the organization's review
allowance. The review is a remote analysis, so the stage has `"reuse": false`.
See `.har/stages/CODERABBIT.md` after install.

## Writing a plugin

A plugin produces evidence, and nothing else. Its stages check the change and
write what they found under `.har/artifacts/<stage>/`. What happens to that
evidence, in a PR, a ticket or a chat, is up to each team. HAR will put
evidence on PRs itself, once, for every plugin.

**A stage may:**

- read the repo, the slot's work dir, git and the slot's env;
- run local tools and the app in the slot (test runners, scanners, a local agent);
- read a tracker or code host to get its inputs (`gh issue view`, `gh pr view`, a ticket URL);
- write under `.har/artifacts/<stage>/` and print its JSON result.

**A stage never:**

- commits, pushes or merges;
- opens, edits or comments on a PR, issue or ticket, or posts to a chat;
- calls a language model API itself. A stage may run a vendor's analysis tool
  that uses one on the vendor's side (the coderabbit plugin runs CodeRabbit's
  CLI), when the stage docs say what the tool sends and what it costs;
- sends data anywhere but HAR's own evidence pipeline (run records, verification
  traces). If a tool it runs talks to its vendor (rule downloads, metrics, as
  Semgrep's `auto` config does), say so in the stage docs and offer a
  `harness.env` setting that avoids it.

Optional CI workflows (`--with-ci`) are the team's own CI, not a stage, and may
report to the vendor when the team sets that up.

**What a plugin may tell the agent.** Three things reach the agent:

| Where | Shown | Use it for |
|---|---|---|
| `nextSteps` | once, after `add-plugin` | one-time setup: install the tool, the first run, where the report lands |
| `sessionNotes` | at every launch | what the agent must do in each session so the stage can produce its evidence |
| stage output (actions, warnings) | each run | what is still missing from the evidence |

All three may only ask for what the stage needs to produce its evidence. For
example, ticket-review needs the agent to write the criteria and its assessment.
None of them may ask for a handoff or publishing step: open a PR, paste into a PR
or ticket, comment, push, commit, complete or tear down.

**Where the rest goes.** Rules about PRs and handoff belong in the team's own
`AGENTS.md`. A plugin's docs may show a pipeline a team can copy, for example:

```markdown
When you open a PR, include .har/artifacts/ticket-review/report.md in its description.
```

HAR's tests check every bundled plugin's `nextSteps`, `sessionNotes` and stage
scripts for publishing wording and commands (`tests/plugin-contract.test.ts`).

**Proving a bundled plugin works.** Each plugin in `src/templates/plugins/` ships
samples in `tests/fixtures/plugin-samples/<id>/`: a starting repo and a list of
cases, with at least one that passes, one that fails and one where the tool is
missing. The `plugin-ready` verification pipeline installs the plugin into throwaway repos
and runs every case in a real slot, then checks that `har env verify` passes and
fails with it. Run it with `scripts/plugin-ready.sh <id>`; CI runs it for every
plugin a pull request changes. Details are in `.har/lines/plugin-ready/README.md`.

## Your own checks

Two paths — pick based on whether the check is project-private or reusable.

### Command stages (not plugins)

Project-specific one-liners (`npm test`, domain scripts) do **not** need a
plugin — register a command stage directly in `.har/stages.json`:

```json
{ "id": "unit-tests-fast", "kind": "test", "command": "npm test", "tier": "quick" }
```

See [Stages and artifacts](/docs/guides/stages/) and `.har/STAGES.md`.

### Local plugins

Anything bigger — a script that needs the slot's env, ports, or artifacts —
is a **local plugin**, project-owned under `.har/plugins/<id>/`:

```bash
har plugin create db-integrity
har env add-plugin db-integrity
```

The scaffold is a complete plugin (manifest, stage script, README, optional
`package.fragment.json`), recorded in `.har/plugins.json` with source `local`.
Publishing it later to npm or git requires zero format changes. Full guide:
[Local plugins](/docs/guides/local-plugins/).

### Publish your own plugin

HAR is open source. Anyone can ship a verification plugin without changing HAR core.

**Start from a local plugin** — `har plugin create <id>` scaffolds the exact
publishable format in `.har/plugins/<id>/`; move it to its own repo or package
when ready.

**Or start from the official boilerplate** (GitHub template + npm package layout):

- Repository: [os-factory/har-plugin](https://github.com/os-factory/har-plugin) (*Use this template*)
- Agent guide (fit + examples): [AGENTS.md](https://github.com/os-factory/har-plugin/blob/main/AGENTS.md)
- Authoring guide: [docs/AUTHORING.md](https://github.com/os-factory/har-plugin/blob/main/docs/AUTHORING.md)
- Try the example: `har env add-plugin github:os-factory/har-plugin`

**1. Author a bundle** — a directory with:

- `template.manifest.json` (required) — `id`, `stages` (or legacy `stage` + `stageId`),
  `verificationStages`, `files`, `nextSteps`, `docsPath`; optional `detect` so
  onboarding adds it where the tool is already used ([see above](#detected-at-onboarding));
  optional `sessionNotes`: short instructions HAR shows the agent at every `har env launch`
  (CLI output and the MCP launch result), for workflow the agent must follow
  during the session (`<slot>` becomes the launched slot's id)
- Stage script(s) under `.har/stages/`
- Optional: `package.fragment.json`, CI workflow, smoke fixtures, adaptation guide

Rename the example `id` / stage, implement the script, run `npm run check-manifest`.
You can also copy an existing bundled plugin under HAR’s `src/templates/plugins/`
(e.g. Playwright or Gitleaks). Manifests prefer `stages: [...]` for one or more stages.

**2. Distribute**

| Channel | How users install |
|---|---|
| Upstream HAR | PR into `src/templates/plugins/<id>/` — after release it appears in `add-plugin --list` |
| Local path | `har env add-plugin ./path/to/plugin` |
| npm | Publish a package whose root has `template.manifest.json` → `har env add-plugin @org/har-…` |
| Git | `har env add-plugin github:org/har-plugin-…` |

**3. Consumers** still only run stages — `har env verify --full`, MCP `har_run_stage` —
never a stack-specific tool API.

There is no separate remote app-store yet: discovery is **bundled with the CLI** or an
**explicit** path / npm / git spec. `har env add-plugin --list` shows the shipped
plugins; community packages install the same way once published.

## Deprecated alias

`har env add-stage playwright` (and `rocketsim`) still works for one release as an
alias of `har env add-plugin`, and prints a deprecation warning. Prefer
`add-plugin` for new docs and skills.
