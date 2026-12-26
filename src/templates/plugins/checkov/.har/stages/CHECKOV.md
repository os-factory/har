# Checkov IaC scan: authoring & adaptation guide

The `iac-scan` stage runs [Checkov](https://github.com/bridgecrewio/checkov) on
the agent's work dir and fails when a check fails. Checkov catches
misconfigurations in infrastructure as code: public or unencrypted storage,
open security groups, privileged or root containers, missing resource limits,
over-broad workflow permissions and about 1,300 other built-in checks across
the default frameworks
(`CKV_*` ids).

It scans these frameworks by default (`HARNESS_CHECKOV_FRAMEWORKS` or a
`framework:` list in the config changes them):

| Framework | Files |
|---|---|
| `terraform` | `*.tf`, `*.tf.json` |
| `cloudformation` | CloudFormation templates (YAML or JSON) |
| `kubernetes` | Kubernetes manifests |
| `helm` | Helm charts (needs `helm` on PATH in native mode; the image has it) |
| `dockerfile` | `Dockerfile`, `*.dockerfile`, `Dockerfile.*` |
| `github_actions` | `.github/workflows/*.yml` |

## Prerequisite

Either of these:

- **`checkov` on PATH at the version set.** `HARNESS_CHECKOV_VERSION` (default
  `3.4.15`) picks the release; install it with `pipx install checkov==3.4.15`
  or `pip install checkov==3.4.15`, see
  [the install docs](https://www.checkov.io/2.Basics/Installing%20Checkov.html).
  To use a checkov that is not on PATH, set `HARNESS_CHECKOV_BIN` in
  `.har/harness.env` to its path. An installed checkov at another version is
  not used. For Helm charts it needs `helm` on PATH, and for kustomizations
  `kubectl` or `kustomize`; the stage stops with an error when the repo has
  charts or kustomizations and the tool is missing, because Checkov would skip
  them without saying so.
- **Docker running.** Otherwise the stage runs the official
  `bridgecrew/checkov` image at that version (about 900 MB to pull on first
  use, helm and kustomize included) with the work dir mounted read-only, no
  network, and at most `HARNESS_CHECKOV_MEMORY_MB` of memory (default 2048) and
  2 CPUs.

The stage fails fast with install hints when neither is available.

## Offline, no API key

The stage never talks to Prisma Cloud or Bridgecrew and sends nothing anywhere:

- `BC_API_KEY`, `PRISMA_API_URL` and `BC_API_URL` are removed from checkov's
  environment, and it runs with `--skip-download` and `BC_SKIP_MAPPING=TRUE`.
- The PyPI version check is off (`CKV_SKIP_PACKAGE_UPDATE_CHECK=true`).
- Terraform module downloads are off (`--download-external-modules false`).
  Helm chart dependencies and kustomize bases are not downloaded. The Docker
  image runs with `--network none`, and a native checkov runs behind a proxy
  that refuses every connection. Charts that ship their dependencies
  (`charts/*.tgz` committed next to `Chart.yaml`) render and are scanned. A chart
  or kustomization that needs a download fails the stage, naming it.
- GitHub, GitLab and Bitbucket API lookups are off.
- A native checkov runs with its own `HOME` under
  `.har/artifacts/iac-scan/home`, so a `~/.checkov.yaml` or a key saved in
  `~/.bridgecrew/credentials` never changes the result.

`HARNESS_CHECKOV_ONLINE=1` lifts these network limits (no API key is used
either way). Checkov may then download Terraform modules when the config or
`HARNESS_CHECKOV_ARGS` asks for it, and helm and kustomize fetch remote
dependencies. Downloaded modules go to `.har/artifacts/iac-scan/modules`, never
into the repo, and a module that fails to download is reported as not scanned.
Set it only when the person agreed, see below.

Without an API key, Checkov has no severities (the platform assigns them), so
there is no severity threshold: every failed check fails the stage, and you
accept the ones you do not want as described below.

## Running

```bash
./.har/stages/iac-scan.sh <agent-id>
```

Checkov walks the folders in `HARNESS_CHECKOV_DIRECTORY`, by default the
config's `directory:` or else the whole repo (a file entry is scanned on its
own).
It skips hidden folders (HAR's `.har/` included, `.github/workflows` excepted),
`node_modules`, `.terraform` and `.serverless`. It does not read `.gitignore`,
so exclude generated folders with `skip-path`. A repo with no infrastructure
files passes with a `note` saying there was nothing to report.

Anything Checkov did not scan fails the stage as an error, listed in
`not_scanned` with the reason. That covers a file it could not parse (Checkov
itself only lists those and exits 0), a Helm chart or kustomization it skipped,
and a Terraform module it did not load: offline, every module whose `source` is
not a local path (`./` or `../`), listed under the `.tf` file that calls it
(Checkov logs nothing about those); online, a module it failed to download
(Checkov only warns in its log). When
the config sets `quiet: true`, which drops that list from Checkov's report, the
stage runs Checkov with a copy of the config that has quiet off.

To accept one, list its path as `not_scanned` shows it in
`HARNESS_CHECKOV_ALLOW_UNSCANNED` (space-separated), so the gap is written
down. The summary keeps it under `accepted_not_scanned`. Prefer fixing the cause:
commit the chart's dependencies (`helm dependency build` writes
`charts/*.tgz`), or try a newer `HARNESS_CHECKOV_VERSION` when Checkov fails to
parse a valid file. `skip-path` works for a file Checkov reaches by walking the
folders, and has no effect on a file inside a Terraform module that another
module loads.

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/iac-scan/report.json` | Checkov JSON report, one entry per framework (passed, failed and skipped checks, parsing errors) |
| `.har/artifacts/iac-scan/checkov.log` | Checkov stderr, for tool errors and skipped charts |

The stage prints a JSON summary to stdout with `status`, `version`, `config`,
`directory`, `frameworks`, `passed_count`, `failed_count`, `skipped_count`,
`failed_by_framework`, `not_scanned`, `accepted_not_scanned` and the first 50
failed checks (rule, framework, file, line, resource, message). Exit code 0 = pass, 1 = failed
checks, or an error such as a broken config or an unscanned file
(`status: "error"` and an `error` message in the JSON).

## Accepting known findings

- **One resource.** Add a comment inside the resource (Terraform, CloudFormation,
  Kubernetes) or anywhere in the Dockerfile:

  ```hcl
  resource "aws_s3_bucket" "logs" {
    #checkov:skip=CKV_AWS_18:Access logs bucket, logging to itself loops
    bucket = "example-logs"
  }
  ```

  Skipped checks show in `skipped_count`, with the reason in the report.
- **A check everywhere.** In `.checkov.yaml` (or `.checkov.yml`) at the repo
  root:

  ```yaml
  skip-check:
    - CKV_AWS_144   # cross-region replication, not needed for this bucket
  ```

- **Report but do not fail.** `soft-fail-on` keeps the check in the report and
  in `failed_count` while the stage passes (the summary's `note` says how many,
  and which setting accepted them).

  ```yaml
  soft-fail-on:
    - CKV_K8S_43
  ```

- **Only some checks.** `check: [CKV_AWS_20, CKV_K8S_*]` runs only those.
- **Folders.** `skip-path: [examples, dist]` (regular expressions).
- **Frameworks.** A top-level `framework:` list in `.checkov.yaml` replaces the
  stage's default list, for example to add `kustomize`, `serverless`, `arm` or
  `bicep`, or to scan only `terraform`.
- **Baseline.** Accept every current finding at once: run
  `checkov -d . --create-baseline` (it writes `.checkov.baseline`), commit it,
  and add `baseline: .checkov.baseline` to `.checkov.yaml`. Only new failures fail
  the stage after that.

Checkov reads the same `.checkov.yaml` in both runner modes and in your own
pre-commit or CI runs, so one file keeps them in step.

## Running it like the repo's CI

When the repo already runs Checkov (a workflow step, the
`bridgecrewio/checkov-action` action, a Makefile target or a pre-commit hook),
its CI decides how this stage is set up. This takes priority over any general
instruction to make the stage pass. Copy the CI setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| `-d charts/app` or `-f main.tf` (one or more); the action's `directory:` or `file:` | `HARNESS_CHECKOV_DIRECTORY="charts/app"` |
| `--config-file .config/.checkov.yml`; the action's `config_file:` | `HARNESS_CHECKOV_CONFIG=.config/.checkov.yml` |
| `--framework terraform helm`; the action's `framework:` | `HARNESS_CHECKOV_FRAMEWORKS="terraform helm"` (`all` for every framework) |
| No `--framework` and no `framework:` in the config (Checkov runs every framework) | `HARNESS_CHECKOV_FRAMEWORKS=all` |
| A pinned Checkov (`checkov==3.3.30`, `bridgecrew/checkov:3.4.14`, `rev: 3.4.14` in pre-commit) | `HARNESS_CHECKOV_VERSION=3.3.30` |
| `--skip-check`, `--check`, `--skip-path`, `--skip-framework`, `--soft-fail-on`, `--hard-fail-on`, `--baseline`, `--var-file` | `HARNESS_CHECKOV_ARGS="--skip-check CKV_AWS_18"` |
| `--soft-fail`, the action's `soft_fail: true`, `continue-on-error`, `\|\| true` | `HARNESS_CHECKOV_REPORT_ONLY=1` |
| `--download-external-modules true` (or `download-external-modules: true` in the config), or charts and kustomizations whose dependencies CI downloads | `HARNESS_CHECKOV_ONLINE=1`, only after asking the person (below) |
| A file, chart or module CI also leaves unscanned (the same `not_scanned` entry appears in Checkov's own output in CI) | `HARNESS_CHECKOV_ALLOW_UNSCANNED="modules/app/ecs.tf"`, after telling the person |

Each release of `bridgecrewio/checkov-action` pins one Checkov release. Read the
`image:` line of its `action.yml` at the tag or commit CI uses (for example
`ghcr.io/bridgecrewio/checkov:3.4.15`). The action's `skip_check`, `check`,
`skip_path`, `skip_framework`, `soft_fail_on`, `hard_fail_on`, `baseline` and
`var_file` inputs go into `HARNESS_CHECKOV_ARGS` as the matching options. `HARNESS_CHECKOV_ARGS` is split on spaces, so give each
option and its value as separate words (`--skip-check CKV_AWS_18,CKV_AWS_21`).
The options for output, API keys and the exit code are refused there, since the
stage sets those itself.

When CI downloads Terraform modules or chart dependencies, ask the person this
question before setting `HARNESS_CHECKOV_ONLINE=1`.

> Your CI lets Checkov download Terraform modules and Helm or kustomize
> dependencies. Should HAR do the same on this machine? Yes scans what CI scans.
> No keeps the scan offline, and the modules and charts it can't download are
> reported as not scanned.

Keep it offline when the answer is no or there is no answer.

Report to the person, without changing it, any CI setup that looks weak, such
as a step that can't fail, many checks skipped, whole folders in `skip-path`, a config
file in the repo that CI never passes or a hook that matches no files, so
Checkov never runs in CI. When the repo doesn't run Checkov, keep the defaults.

## Checkov or Trivy

The Trivy plugin's `vuln-scan` stage also finds IaC misconfigurations (Trivy's
`misconfig` scanner), next to vulnerable dependencies, and runs at `full`.

- Pick **Checkov** (`iac-scan`, `quick`, every verify) when infrastructure code
  is a main part of the repo: it has more IaC checks, graph checks across
  Terraform resources, Helm rendering and GitHub Actions checks, and runs fully
  offline.
- Pick **Trivy** when you mainly want dependency CVEs and a light IaC pass on
  full verify.
- Running both is fine. To avoid two reports of the same misconfiguration, set
  `HARNESS_TRIVY_SCANNERS=vuln` in `.har/harness.env` so Trivy keeps to
  dependencies.
