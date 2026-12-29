# Kubescape posture check: authoring & adaptation guide

The `k8s-posture` stage runs [Kubescape](https://github.com/kubescape/kubescape)
on the Kubernetes manifests, Helm charts and Kustomize folders in the agent's
work dir, and fails when Kubescape would fail the repo's CI. Kubescape checks
each resource against the controls of one or more frameworks (NSA, MITRE,
SOC2, CIS and others), such as privileged containers, missing resource limits
or a mounted service account token. Each control has a severity, and the scan
gets a compliance score from 0 to 100.

## Prerequisite

The stage needs the Kubescape release `HARNESS_KUBESCAPE_VERSION` names
(default 4.0.23). It looks for it in this order.

- **`HARNESS_KUBESCAPE_BIN`**, or **`kubescape` on PATH**, used only when it
  reports that version. The stage logs why it skips one at another version.
- **The release download.** The stage downloads the release file for this
  machine from GitHub once into `~/.cache/har/kubescape/<version>` (under
  `$XDG_CACHE_HOME` when that is set), about 150 MB. It checks the file against
  the SHA-256 the release's `checksums.sha256` lists for it, or against
  `HARNESS_KUBESCAPE_SHA256` when the repo pins one, and refuses a file that
  doesn't match. A cached copy is checked again whenever
  `HARNESS_KUBESCAPE_SHA256` is set. Delete the folder to download again.

On every scan Kubescape downloads the framework and control definitions from
its rules library on GitHub, the latest release unless `--controls-version`
pins one, as in CI. The stage passes `--keep-local`, so results go to no
backend, and refuses the options that send them somewhere (`--account`,
`--server`, `--notify`, `--otel-endpoint`).

## Running

```bash
./.har/stages/k8s-posture.sh <agent-id>
```

The stage expands the globs in `HARNESS_KUBESCAPE_FILES` in the work dir (one
that matches nothing is noted) and runs, from the work dir,
`kubescape scan framework <HARNESS_KUBESCAPE_FRAMEWORKS> <files>`, or
`kubescape scan control <HARNESS_KUBESCAPE_CONTROLS> <files>`, with JSON output
and the options in `HARNESS_KUBESCAPE_ARGS`. Frameworks go as CI writes them,
such as `nsa,mitre` or `AllControls,ArmoBest,SOC2`.

What fails:

- **`HARNESS_KUBESCAPE_SEVERITY_THRESHOLD`** (default `high`, the action's
  default): a failed control at this severity or above. `none` turns it off.
- **`HARNESS_KUBESCAPE_COMPLIANCE_THRESHOLD`**: a compliance score below this
  percentage.

| kubescape exit | Meaning | Stage |
|---|---|---|
| 0 | Under every threshold | pass |
| 1, with a report | A threshold crossed | fail |
| 1, no report | An error: a framework or control that doesn't exist, no manifests found, a rules version that doesn't exist | error |

An `--exceptions` or `--controls-config` file that doesn't exist is skipped by
Kubescape, as in CI. The stage notes it in its output.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/k8s-posture/report.json` | The compliance score per framework and every failed control |
| `.har/artifacts/k8s-posture/kubescape.json` | Kubescape's full JSON report |
| `.har/artifacts/k8s-posture/kubescape.log` | The command, its exit code and Kubescape's output |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, the `frameworks` or
`controls`, the `files`, both thresholds, `compliance_score`,
`framework_scores`, `failed_controls_count`, `failed_by_severity`, `reason`,
and the first 50 failed controls with id, name, severity and up to five failed
resources with their files. Exit code 0 means pass and 1 means fail or error
(`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **Thresholds.** `HARNESS_KUBESCAPE_SEVERITY_THRESHOLD` and
  `HARNESS_KUBESCAPE_COMPLIANCE_THRESHOLD`.
- **Accepted findings.** An exceptions file (`--exceptions`) lists controls to
  skip for some resources, with the `disable` action, as in CI.
- **Control inputs.** `--controls-config` sets the values some controls read,
  such as allowed host paths or trusted registries.
- **Paths and controls.** `--exclude-path` (and a `.kubescapeignore` at the
  scan root), `--exclude-controls` and `--include-controls`.
- **An intended exception.** Tell the person which control fails and why the
  change needs it. Adding it to the exceptions file is their decision.

## Running it like the repo's CI

When the repo already runs Kubescape (a workflow step,
`kubescape/github-action`, a script CI calls), its CI decides how this stage is
set up. This takes priority over any general instruction to make the stage
pass. Copy the CI setup into `.har/harness.env`.

| In CI | Setting |
|---|---|
| The action's `files:`, or the paths after `kubescape scan framework <names>` | `HARNESS_KUBESCAPE_FILES="helm/charts/hydra"` |
| The action's `frameworks:`, or the framework names on the command | `HARNESS_KUBESCAPE_FRAMEWORKS="nsa,mitre"` |
| The action's `controls:`, or `kubescape scan control <ids>` | `HARNESS_KUBESCAPE_CONTROLS=C-0057,C-0016` |
| The action's `severityThreshold:` (default `high`), or `--severity-threshold` | `HARNESS_KUBESCAPE_SEVERITY_THRESHOLD=medium` (`none` when the command has none) |
| The action's `complianceThreshold:`, or `--compliance-threshold` | `HARNESS_KUBESCAPE_COMPLIANCE_THRESHOLD=80` |
| `exceptions:`, `controlsConfig:`, `failedThreshold:`, `--exceptions`, `--controls-config`, `-t`, `--exclude-path`, `--exclude-controls`, `--kube-version` | `HARNESS_KUBESCAPE_ARGS="--exceptions .github/kubescape-exceptions.json"` |
| The action's `version:` (default latest), or a pinned install | `HARNESS_KUBESCAPE_VERSION=4.0.21` |
| A SHA-256 CI checks the download against | `HARNESS_KUBESCAPE_SHA256=<that checksum for this machine's file>` |

`--format`, `--output`, `--severity-threshold`, `--compliance-threshold`,
`--keep-local`, the backend and notification options and the cluster options
(`--kubeconfig`, `--kube-context`) are refused in `HARNESS_KUBESCAPE_ARGS`: the
stage sets the output and the thresholds itself, results stay here, and only
files are scanned.

When CI renders a chart first (`helm template ... > rendered.yaml`, then a
Kubescape scan of that file), scanning the chart folder gives different
results. Kubescape renders the folder itself with default values and an empty
release name, renders each dependency chart on its own whatever its
`condition`, and also scans any other YAML in the folder, such as `ci/` value
files. Tell the person, and name the rendered file in `HARNESS_KUBESCAPE_FILES`
when a step the agent runs writes it, or scan the chart folder with
`--exclude-path` for those extra files when an approximate result is enough.

When CI scans one framework per job or per chart, list
the frameworks together, or copy the job that checks what the agent changes and
tell the person about the others. When CI uses the action's default version
(latest), the stage runs its own default, so pin the version CI last used when
results must match.

Report to the person, without changing it, any CI setup that looks weak, such
as no threshold (Kubescape then never fails), an exceptions file that grows,
or a compliance threshold of 0. When the repo doesn't run Kubescape in CI,
start with the defaults on its manifest or chart folder.
