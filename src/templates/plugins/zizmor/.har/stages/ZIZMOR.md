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
  use) with the work dir mounted read-only.

The stage fails fast with install hints when neither is available.

## Offline, no GitHub token

The stage always runs `zizmor --offline` and never hands it `GH_TOKEN`,
`GITHUB_TOKEN` or `ZIZMOR_GITHUB_TOKEN`, so it needs no token and sends nothing
anywhere. zizmor then skips its online audits (`impostor-commit`, `ref-confusion`,
`known-vulnerable-actions`, `stale-action-refs`, `ref-version-mismatch`). Run
`zizmor .` with a token by hand, or in CI, when you want those too.

## Running

```bash
./.har/stages/actions-security.sh <agent-id>
```

zizmor collects inputs from the work dir itself: workflows in `.github/workflows/`,
composite actions (`action.yml`) anywhere, and Dependabot configs, with
`.gitignore` respected. A repo with none of them passes with a `note` saying there
was nothing to audit. A workflow that is not valid YAML is skipped with a warning
in the log, not failed.

## Artifacts

Written to the **main repo root**, not the worktree:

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
  (default, every finding fails, like zizmor's own exit code), `low`, `medium` or
  `high`. Findings below it stay in the report and do not fail the stage.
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
