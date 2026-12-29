# Kyverno policy check: authoring & adaptation guide

The `kyverno-check` stage runs the [Kyverno](https://kyverno.io) CLI on the
agent's work dir the way the repo's CI runs it, and fails when Kyverno would
fail CI. Kyverno is a Kubernetes policy engine. Its policies are YAML, and the
CLI checks them without a cluster in two ways.

- **`kyverno test`** runs a policy's own tests. A `kyverno-test.yaml` names the
  policies, the sample resources and the result each resource should get
  (`pass`, `fail`, `skip`). A test fails when Kyverno gives a different result.
- **`kyverno apply`** applies the policies to the repo's real manifests. A
  manifest that breaks a policy fails.

## Prerequisite

The stage needs the Kyverno CLI release `HARNESS_KYVERNO_VERSION` names
(default 1.19.2). It looks for it in this order.

- **`HARNESS_KYVERNO_BIN`**, or **`kyverno` on PATH**, used only when it
  reports that version. The stage logs why it skips one at another version.
- **The release download.** The stage downloads the `kyverno-cli` archive for
  this machine from GitHub once into `~/.cache/har/kyverno/<version>` (under
  `$XDG_CACHE_HOME` when that is set), about 50 MB. It checks the archive
  against the SHA-256 the release's `checksums.txt` lists for it, or against
  `HARNESS_KYVERNO_SHA256` when the repo pins one, and refuses an archive that
  doesn't match. Delete the folder to download again.

The default is 1.19.2 because Kyverno 1.20 no longer runs the classic
`kyverno.io/v1` policy types (`ClusterPolicy`, `Policy`), which most repos
still use. 1.19.2 runs those and the newer `policies.kyverno.io` types
(`ValidatingPolicy` and the rest), and warns that the classic ones are
deprecated. The stage reports those warnings.

The stage needs Kyverno 1.15.0 or later, the first release whose `kyverno test`
and `kyverno apply` write JSON, and refuses an older version. When the repo's CI
pins an older one (`kyverno/action-install-cli` installs 1.10.3 when no
`release` is given), use the default and tell the person their CI runs an old
Kyverno.

## What it checks

**Policy tests.** By default the stage finds every folder holding a
`kyverno-test.yaml` that git tracks or would track (ignored folders such as
`node_modules` stay out) and runs `kyverno test` on them. A `--file-name` in
`HARNESS_KYVERNO_TEST_ARGS` changes the file name it looks for. Set
`HARNESS_KYVERNO_TESTS` to the folders the repo's CI passes to `kyverno test`
instead, separated by spaces, or to `none` when CI doesn't run the tests.
Kyverno reads a folder recursively, so a folder inside another listed one is
dropped and its tests run once.

**Policies on manifests.** Set `HARNESS_KYVERNO_POLICIES` (the policy files or
folders) and `HARNESS_KYVERNO_RESOURCES` (the manifest files or folders) to the
paths the repo's CI passes to `kyverno apply`. Both are needed. The stage then
runs `kyverno apply` too.

Paths and globs expand in the work dir the way CI's shell does, and a glob that
matches nothing is dropped with a note. `**` is refused, since the stage's
shell (bash 3.2 on macOS) doesn't expand it; name the folder instead. With no
test folder found and no apply paths set, the stage stops with an error naming
what to set.

## Running

```bash
./.har/stages/kyverno-check.sh <agent-id>
```

| Result | Stage |
|---|---|
| Every test gets its expected result, and no manifest breaks a policy | pass |
| A test gets another result (`Want fail, got pass`), or `kyverno apply` reports a `fail` or `error` result | fail |
| Kyverno can't load a policy, test file or resource, or exits non-zero with no failing result | error |

A policy whose action is `Audit` still reports `fail` in `kyverno apply`, as in
CI. `--audit-warn` in `HARNESS_KYVERNO_APPLY_ARGS` turns classic `Audit`
policies into warnings (Kyverno 1.19.2 still fails `ValidatingPolicy` ones).
Kyverno's own exit code decides, so `--warn-exit-code` works as in CI.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/kyverno-check/report.json` | Each test file's results, and the `kyverno apply` policy report |
| `.har/artifacts/kyverno-check/kyverno.log` | Each command, its exit code and Kyverno's full output |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `test_folders`,
`test_files`, `tests_run`, `tests_failed`, the `apply_summary` (pass, fail,
warn, error, skip), `reason`, the first 50 failures with their policy, rule,
resource and reason or message, and Kyverno's warnings. A test file that ran no
test is named in `test_files_without_results`. Exit code 0 means pass and 1
means fail or error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **A test's expected result.** Change the `result` in `kyverno-test.yaml`
  only when the policy change that causes it is intended.
- **Accept a reviewed exception.** Add a `PolicyException` and pass it as CI
  does, with `--exceptions` in `HARNESS_KYVERNO_APPLY_ARGS` or `exceptions:` in
  the test file.
- **Some test cases only.** `--test-case-selector` in
  `HARNESS_KYVERNO_TEST_ARGS`, as Kyverno documents.

## Running it like the repo's CI

When the repo already runs Kyverno (a workflow step, a script CI calls, a
pre-commit hook), its CI decides how this stage is set up. This takes priority
over any general instruction to make the stage pass. Copy the CI setup into
`.har/harness.env`.

| In CI | Setting |
|---|---|
| The folders after `kyverno test` | `HARNESS_KYVERNO_TESTS="policies/tests"` |
| `kyverno test` options (`--file-name`, `--test-case-selector`, `--detailed-results`, `--require-tests`, `--warnings-as-errors`) | `HARNESS_KYVERNO_TEST_ARGS="--warnings-as-errors"` |
| The policy paths after `kyverno apply` | `HARNESS_KYVERNO_POLICIES="kubernetes/apps/kyverno/policies"` |
| The paths after `--resource` / `-r` | `HARNESS_KYVERNO_RESOURCES="kubernetes/apps"` |
| `kyverno apply` options (`--exceptions`, `--values-file`, `--set`, `--warn-exit-code`, `--audit-warn`) | `HARNESS_KYVERNO_APPLY_ARGS="--exceptions policies/exceptions --warn-exit-code 3"` |
| The release CI installs (`release:` on `kyverno/action-install-cli`, a download URL, a container tag) | `HARNESS_KYVERNO_VERSION=1.17.1` |
| A SHA-256 CI checks the download against | `HARNESS_KYVERNO_SHA256=<that checksum for this machine's archive>` |

CI checksums are for the Linux archive, so copy one only when it matches this
machine's archive (listed in the release's `checksums.txt`). Output options
(`-o`, `--output-format`, `--remove-color`, `--fail-only`, `-p`, `--table`) are
dropped with a note, since the stage reads JSON. `--cluster` and other options
that read a live cluster are refused. Quotes in the `_ARGS` settings work as in
the CI command.

The stage runs one `kyverno test` and at most one `kyverno apply`. When CI runs
several apply steps with different policies or manifests, copy the one that
checks what the agent changes, and tell the person about the others. When CI
renders the manifests first (`helm template`, `kustomize build`), the stage
does not run that step: point `HARNESS_KYVERNO_RESOURCES` at plain manifests,
and tell the person what is not checked.

Report to the person, without changing it, any CI setup that looks weak, such as
a step with `continue-on-error`, `--warn-exit-code 0`, a Kyverno older than
1.15.0, or a `kyverno-test.yaml` whose results list is empty. When the repo doesn't run Kyverno in CI, start with
its `kyverno-test.yaml` folders.

## Kyverno and other scanners

Kyverno runs only the team's own policies. `conftest` runs Rego policies on the
same manifests, `kubescape` checks them against ready-made frameworks (NSA,
MITRE, CIS), and `checkov` and `trivy` scan Kubernetes, Terraform and
Dockerfiles with their own rules.
