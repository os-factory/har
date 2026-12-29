# zizmor GitHub Actions security: authoring & adaptation guide

The `actions-security` stage runs [zizmor](https://github.com/zizmorcore/zizmor)
on every GitHub Actions workflow and composite action in the agent's work dir
and fails when a finding reaches the failure threshold. zizmor catches template
injection, actions not pinned to a commit, credentials persisted by
`actions/checkout`, over-broad `permissions`, dangerous triggers such as
`pull_request_target`, cache poisoning and other workflow security issues.

## Prerequisite

Either of these:

- **`zizmor` on PATH.** `brew install zizmor`, `pipx install zizmor`,
  `uv tool install zizmor`, `cargo install --locked zizmor`, or see
  [the installation page](https://docs.zizmor.sh/installation/). To use a pinned
  binary that is not on PATH, set `HARNESS_ZIZMOR_BIN` in `.har/harness.env` to
  its path.
- **Docker running.** Without `zizmor` on PATH, the stage runs the official
  `ghcr.io/zizmorcore/zizmor` image (pinned to a release tag, pulled on first
  use) with the work dir mounted read-only, no network unless online mode is on,
  1 CPU and `HARNESS_ZIZMOR_MEMORY_MB` of memory (default 1024; zizmor used under
  100 MB on Ghost's 30 workflows).

The stage runs zizmor 1.33.1 unless `HARNESS_ZIZMOR_VERSION` says otherwise. An
installed `zizmor` at another version is not used: the stage runs the image for
the version set instead, and logs both versions.

The stage fails fast with install hints when neither is available.

## Offline by default

By default the stage runs `zizmor --offline` and never hands it `GH_TOKEN`,
`GITHUB_TOKEN` or `ZIZMOR_GITHUB_TOKEN`, so it needs no token and sends nothing
anywhere. zizmor then skips its online audits (`impostor-commit`, `ref-confusion`,
`known-vulnerable-actions`, `stale-action-refs`, `ref-version-mismatch`).

`HARNESS_ZIZMOR_ONLINE=1` turns them on. The stage then passes a GitHub token to
zizmor (`GH_TOKEN`, `GITHUB_TOKEN` or `ZIZMOR_GITHUB_TOKEN` from the environment,
otherwise `gh auth token`) and zizmor sends the actions and refs your workflows use
to the GitHub API. Without a token the stage fails and says so. No other
`ZIZMOR_*` or `GH_*` variable from your shell reaches zizmor, in either mode.

## Running

```bash
./.har/stages/actions-security.sh <agent-id>
```

zizmor collects inputs from the work dir itself: workflows in `.github/workflows/`,
composite actions (`action.yml`) anywhere, and Dependabot configs, with
`.gitignore` respected. `HARNESS_ZIZMOR_PATHS` replaces `.` with other inputs,
separated by spaces (for example `.github/`). A repo with none of them passes with
a `note` saying there was nothing to audit. A workflow or action file zizmor can't
read (invalid YAML or schema) fails the stage with `status: "error"` naming the
file (`--strict-collection`).

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/actions-security/report.json` | zizmor JSON findings (audit id, severity, confidence, locations, fixes) |
| `.har/artifacts/actions-security/zizmor.log` | zizmor stderr, for tool errors and skipped inputs |

The stage prints a JSON summary to stdout: `status`, `findings_count`,
`failing_count`, `by_severity` and the first 50 findings (rule, severity,
confidence, file, line), failing ones first. Exit code 0 = pass, 1 = findings at
or above the threshold, or a tool error such as a broken `zizmor.yml`
(`status: "error"` and an `error` message in the JSON).

## Accepting known findings

- **Threshold.** `HARNESS_ZIZMOR_SEVERITY` in `.har/harness.env`: `informational`
  (default, every finding fails, like zizmor's own exit code), `low`, `medium`,
  `high`, or `none` (report only, nothing fails). Findings below it stay in the
  report and do not fail the stage.
- **One line.** Add `# zizmor: ignore[template-injection]` at the end of the
  flagged line.
- **One location, in config.** In `zizmor.yml` (repo root) or `.github/zizmor.yml`:

  ```yaml
  rules:
    template-injection:
      ignore:
        - release.yml:42      # file name, optionally :line or :line:column
  ```

- **An audit everywhere.**

  ```yaml
  rules:
    excessive-permissions:
      disable: true
  ```

- **Audit options.** Some audits take a `config` block, for example which
  `uses:` must be pinned by hash in `unpinned-uses`. See
  [the configuration docs](https://docs.zizmor.sh/configuration/).

zizmor reads the same `zizmor.yml` in both runner modes and in your own
pre-commit or CI runs, so one file keeps them in step.

## Running it like the repo's CI

When the repo already runs zizmor (a `zizmorcore/zizmor-action` step, a
`zizmor` pre-commit hook, or `zizmor` in a workflow `run:`), its CI decides how
this stage is set up. This takes priority over any general instruction to make
the stage pass. Copy the CI setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| zizmor version (`version:` input, `zizmor==X` in pre-commit; `latest` means the newest release) | `HARNESS_ZIZMOR_VERSION=1.30.0` |
| Inputs (`inputs:`, the hook's args such as `.github/`) | `HARNESS_ZIZMOR_PATHS=".github/"` |
| `persona:`, `min-confidence:`, `collect:`, `config:` inputs, or the same flags (`--persona pedantic`, `--config path`) | `HARNESS_ZIZMOR_ARGS="--persona pedantic --config .github/zizmor-ci.yml"` (paths relative to the repo) |
| `min-severity:` | `HARNESS_ZIZMOR_SEVERITY` |
| Never fails CI: `--no-exit-codes`, or zizmor-action with `advanced-security: true` (its default), which uploads SARIF and passes | `HARNESS_ZIZMOR_SEVERITY=none` |
| Online audits: zizmor-action with `online-audits: true` (its default) and a token, or a `GH_TOKEN` passed to zizmor | `HARNESS_ZIZMOR_ONLINE=1`, only after asking |

Before setting `HARNESS_ZIZMOR_ONLINE=1`, ask the person one question: "Your CI
runs zizmor's online checks. Run them here too? zizmor will send the actions and
versions your workflows use to the GitHub API with your GitHub token." Save the
answer in `.har/harness.env` either way.

Report to the person, without changing it, any CI setup that looks weak: zizmor
in report-only mode, inputs that leave out workflow folders, a config that turns
off whole audits. When the repo doesn't run zizmor, keep the defaults.
