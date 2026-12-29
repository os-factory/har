# TFLint check: authoring & adaptation guide

The `terraform-lint` stage runs [TFLint](https://github.com/terraform-linters/tflint)
on the Terraform in the agent's work dir, and fails when TFLint would fail the
repo's CI. TFLint catches mistakes `terraform validate` lets through: an
instance type that doesn't exist, deprecated syntax, unused variables, missing
version constraints. Its rulesets for AWS, Google Cloud and Azure add provider
rules. The repo's `.tflint.hcl` declares the rulesets and turns rules on or
off.

## Prerequisite

The stage needs the TFLint release `HARNESS_TFLINT_VERSION` names (default
0.66.0). It looks for it in this order.

- **`HARNESS_TFLINT_BIN`**, or **`tflint` on PATH**, used only when it reports
  that version. The stage logs why it skips one at another version.
- **The release download.** The stage downloads the release zip for this
  machine from GitHub once into `~/.cache/har/tflint/<version>` (under
  `$XDG_CACHE_HOME` when that is set) and checks it against the SHA-256 the
  release's `checksums.txt` lists for it, or against `HARNESS_TFLINT_SHA256`
  when the repo pins one. It needs `unzip`. Delete the folder to download
  again.

Before each run the stage runs `tflint --init`, which installs the rulesets
the config declares from GitHub into `~/.cache/har/tflint/plugins`, or into
`TFLINT_PLUGIN_DIR` when that is set. Installed rulesets are reused. GitHub
limits how often a machine can look up releases without a token, so set
`GITHUB_TOKEN` in the environment if `--init` reports a rate limit, as CI does.

## Running

```bash
./.har/stages/terraform-lint.sh <agent-id>
```

For each folder in `HARNESS_TFLINT_DIRS` (default `.`), the stage runs, from
the work dir, `tflint --chdir=<folder> --init`, then
`tflint --chdir=<folder> --format=json` with the options in
`HARNESS_TFLINT_ARGS`. `--init` gets the same `--config` and `--recursive`.
`$GITHUB_WORKSPACE` and `$WORK_DIR` in the options mean the work dir, so
`--config "$GITHUB_WORKSPACE/.tflint.hcl"` works as in CI.

| tflint exit | Meaning | Stage |
|---|---|---|
| 0 | No issue at the failure severity | pass |
| 2 | Issues at the failure severity (every issue by default) | fail |
| 1 | An error: a config that doesn't load, a ruleset that isn't installed, Terraform that doesn't parse, a module `--call-module-type=all` needs that isn't downloaded | error |

`--minimum-failure-severity=error` or `=warning` raises the failure severity.
Issues below it are still listed, and the stage passes.

With `--recursive`, TFLint runs in every folder that holds `.tf` files and
loads each folder's own `.tflint.hcl`. A relative `--config` is looked up in
each folder too, so CI that shares one config passes it as
`--config "$GITHUB_WORKSPACE/.tflint.hcl"`.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/terraform-lint/report.json` | Every issue with rule, severity, message, file and line, and any errors |
| `.har/artifacts/terraform-lint/tflint.log` | The commands, their exit codes and TFLint's output |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `dirs`, the
`options`, `issues_count`, `issues_by_severity` (error, warning, notice),
`reason`, and the first 50 issues with rule, severity, message, file and line.
Exit code 0 means pass and 1 means fail or error (`status: "error"` and an
`error` message in the JSON).

## Tuning what fails

- **Rules and rulesets.** The repo's `.tflint.hcl` (`plugin` and `rule`
  blocks), or `--enable-rule`, `--disable-rule` and `--only` in
  `HARNESS_TFLINT_ARGS`.
- **Failure severity.** `--minimum-failure-severity`.
- **A finding on one line.** A `# tflint-ignore: <rule>` comment above it.
- **An intended exception.** Tell the person which rule fails and why the
  change needs it. Disabling the rule or adding an ignore comment is their
  decision.

## Running it like the repo's CI

When the repo already runs TFLint (a workflow step,
`terraform-linters/setup-tflint`, the `terraform_tflint` pre-commit hook, a
Makefile target CI calls), its CI decides how this stage is set up. This takes
priority over any general instruction to make the stage pass. Copy the CI
setup into `.har/harness.env`.

| In CI | Setting |
|---|---|
| The folder TFLint runs in (`working-directory:`, `--chdir`, `cd`), or one job per folder | `HARNESS_TFLINT_DIRS="infra modules/vpc"` |
| `--recursive`, `--config`, `--minimum-failure-severity`, `--only`, `--enable-rule`, `--disable-rule`, `--filter`, `--call-module-type`, `--var-file` | `HARNESS_TFLINT_ARGS="--recursive --config \"\$GITHUB_WORKSPACE/.tflint.hcl\""` |
| `tflint_version:` of `setup-tflint`, `tflint-version:`, or a pinned install | `HARNESS_TFLINT_VERSION=0.64.0` |
| A SHA-256 CI checks the download against | `HARNESS_TFLINT_SHA256=<that checksum for this machine's zip>` |
| A config CI copies in first (`tflint-load-config-action`, a `curl` of a shared `.tflint.hcl`) | Tell the person: the stage uses the config in the repo |

The `terraform_tflint` pre-commit hook (pre-commit-terraform) runs TFLint in
each folder that holds the changed `.tf` files, and in every such folder when
CI runs `pre-commit run --all-files`. Copy that as `--recursive`, and each
`--args=<option>` of the hook into `HARNESS_TFLINT_ARGS`.

`--format`, `--fix`, `--force`, `--init`, `--chdir` and `--langserver` are
refused in `HARNESS_TFLINT_ARGS`: the stage sets the output and the folders,
runs `--init`, and fails where TFLint's exit code says.

When CI runs `terraform init` first so that `--call-module-type=all` can check
remote modules, the stage does not run it. Tell the person, and use the
default (`local`) unless the agent downloads the modules. When CI pins no
version, the stage runs its own default, so pin the version CI last used when
results must match.

Report to the person, without changing it, any CI setup that looks weak, such
as `--force` (TFLint then never fails), a `--minimum-failure-severity=error`
that hides warnings CI once failed on, or rulesets turned off. When the repo
doesn't run TFLint in CI, start with the defaults on its Terraform folder and
`--recursive`.
