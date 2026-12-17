# Checkov IaC scan: authoring & adaptation guide

The `iac-scan` stage runs [Checkov](https://github.com/bridgecrewio/checkov) on
the agent's work dir and fails when a check fails. Checkov catches
misconfigurations in infrastructure as code: public or unencrypted storage,
open security groups, privileged or root containers, missing resource limits,
over-broad workflow permissions and about 1,300 other built-in checks across
the default frameworks
(`CKV_*` ids).

It scans these frameworks by default:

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

- **`checkov` on PATH.** `pipx install checkov`, `pip install checkov` or
  `brew install checkov`, see
  [the install docs](https://www.checkov.io/2.Basics/Installing%20Checkov.html).
  To use a checkov that is not on PATH, set `HARNESS_CHECKOV_BIN` in
  `.har/harness.env` to its path.
- **Docker running.** Without `checkov` on PATH, the stage runs the official
  `bridgecrew/checkov` image (pinned to a release tag, about 200 MB to pull on
  first use) with the work dir mounted read-only and no network.

The stage fails fast with install hints when neither is available.

## Offline, no API key

The stage never talks to Prisma Cloud or Bridgecrew and sends nothing anywhere:

- `BC_API_KEY`, `PRISMA_API_URL` and `BC_API_URL` are removed from checkov's
  environment, and it runs with `--skip-download` and `BC_SKIP_MAPPING=TRUE`.
- The PyPI version check is off (`CKV_SKIP_PACKAGE_UPDATE_CHECK=true`).
- Terraform module downloads are off (`--download-external-modules false`), and
  Helm chart dependencies and kustomize bases from remote repos are not fetched
  (`CHECKOV_HELM_ALLOWED_REMOTE_REPOS=none`,
  `CHECKOV_KUSTOMIZE_ALLOWED_REMOTE_PREFIXES=none`). A Helm chart with remote
  dependencies is skipped with a warning in the log.
- GitHub, GitLab and Bitbucket API lookups are off.
- A native checkov runs with its own `HOME` under
  `.har/artifacts/iac-scan/home`, so a `~/.checkov.yaml` or a key saved in
  `~/.bridgecrew/credentials` never changes the result. The Docker image runs with
  `--network none`.

Without an API key, Checkov has no severities (the platform assigns them), so
there is no severity threshold: every failed check fails the stage, and you
accept the ones you do not want as described below.

## Running

```bash
./.har/stages/iac-scan.sh <agent-id>
```

Checkov walks the work dir itself. It skips hidden folders (HAR's `.har/`
included, `.github/workflows` excepted), `node_modules`, `.terraform` and
`.serverless`. It does not read `.gitignore`, so exclude generated folders with
`skip-path`. A repo with no infrastructure files passes with a `note` saying
there was nothing to report. Files Checkov cannot parse are listed in
`parsing_errors` and do not fail the stage.

## Artifacts

Written to the **main repo root**, not the worktree:

| Path | Content |
|---|---|
| `.har/artifacts/iac-scan/report.json` | Checkov JSON report, one entry per framework (passed, failed and skipped checks, parsing errors) |
| `.har/artifacts/iac-scan/checkov.log` | Checkov stderr, for tool errors and skipped charts |

The stage prints a JSON summary to stdout: `status`, `passed_count`,
`failed_count`, `skipped_count`, `failed_by_framework` and the first 50 failed
checks (rule, framework, file, line, resource, message). Exit code 0 = pass,
1 = failed checks, or a tool error such as a broken `.checkov.yaml`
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
  in `failed_count` while the stage passes (the summary says how many were
  accepted).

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
