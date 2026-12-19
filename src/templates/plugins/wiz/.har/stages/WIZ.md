# Wiz scan (`wiz-scan` stage)

Installed by `har env add-plugin wiz`. The `wiz-scan` stage (kind `test`, tier
`full`) runs the Wiz CLI on the agent work dir on every `har env verify --full`
and passes or fails on the team's Wiz policies.

The pass and fail rules live in the team's Wiz tenant. Policies, their BLOCK or
AUDIT enforcement and ignore rules are set there by the security team, and this
stage applies them as Wiz returns them.

## Requirements

- **A Wiz tenant.** Every scan logs in to Wiz before it reads a file, including
  scans that are not published. Without a login the stage fails and says so.
- **A login on this machine,** one of:
  - a Wiz service account. Export `WIZ_CLIENT_ID` and `WIZ_CLIENT_SECRET` in the
    shell that runs `har`. Keep them out of `.har/harness.env`, which is committed.
    The stage leaves them in the environment, where `wizcli` reads them, so they
    never appear on a command line.
  - the person's own Wiz login, with `HARNESS_WIZ_DEVICE_CODE=1`. The stage prints the
    login link from `wizcli` and waits while the person signs in.
- **The Wiz CLI** at `HARNESS_WIZ_VERSION` (1.89.0 by default). The stage uses
  `wizcli` on PATH or `HARNESS_WIZ_BIN` at that version. Otherwise it downloads
  `https://downloads.wiz.io/v1/wizcli/<version>/wizcli-<os>-<arch>` once (about
  280 MB) into `~/.cache/har/wizcli/<version>` and checks it against the SHA-256
  Wiz publishes next to it.

## What it runs

The stage copies the files git sees in the work dir (tracked and new files,
`.gitignore` respected, HAR's own `.har/` left out) to a temporary folder and
scans that copy. CI scans a fresh checkout, and the copy matches it. Installed
dependencies such as `node_modules`, build output and HAR's artifacts stay out
of the scan.

```bash
wizcli scan dir . --no-telemetry --no-color --no-style \
  --json-output-file .har/artifacts/wiz-scan/result.json \
  --sarif-output-file .har/artifacts/wiz-scan/result.sarif \
  --timeout 30m --name <repo>@<branch> --tags source=har --no-publish \
  [--policies ...] [--disabled-scanners ...] [--types ...] [--projects ...]
```

All of Wiz's directory scanners run unless `HARNESS_WIZ_DISABLED_SCANNERS` turns
some off: Vulnerability, Secret, SensitiveData, Misconfiguration,
SoftwareSupplyChain, AIModels, SAST, AISecurity and Malware.

## What fails the stage

| Check | Fails when |
|---|---|
| Login | `WIZ_CLIENT_ID` or `WIZ_CLIENT_SECRET` is missing (without device code), or Wiz rejects the login |
| CLI | the pinned release can't be downloaded or fails its SHA-256 check, or `HARNESS_WIZ_BIN` is at another version |
| Scan | `wizcli` exits without a result, or Wiz reports the scan state as anything but `SUCCESS` |
| Verdict | Wiz returns `FAILED_BY_POLICY`, or `wizcli` exits 4 (a policy with BLOCK enforcement) |
| Settings | a setting below has a value it doesn't accept |

`WARN_BY_POLICY` (only AUDIT policies matched) passes, with the matched policies
listed. `PASSED_BY_POLICY` passes.

## Output

The stage prints a JSON summary with the verdict, the policies applied, each
failed policy with its type and enforcement, finding counts per scanner (by
severity where Wiz gives one), the files scanned, and the Wiz report link when
the scan was published. Wiz's full result is in
`.har/artifacts/wiz-scan/result.json`, its SARIF in `result.sarif` and the CLI
log in `wizcli.log`. Wiz redacts secret values in its result.

## Settings (`.har/harness.env`)

| Setting | Default | Wiz CLI flag |
|---|---|---|
| `HARNESS_WIZ_VERSION` | `1.89.0` | the release to run |
| `HARNESS_WIZ_POLICIES` | the service account's policies | `--policies` (comma separated names) |
| `HARNESS_WIZ_DISABLED_SCANNERS` | none | `--disabled-scanners` |
| `HARNESS_WIZ_TYPES` | all | `--types` (IaC types) |
| `HARNESS_WIZ_PROJECTS` | the service account's projects | `--projects` |
| `HARNESS_WIZ_PUBLISH` | `0` | `1` drops `--no-publish` |
| `HARNESS_WIZ_REPORT_ONLY` | `0` | `1` passes the stage on any verdict, with a note |
| `HARNESS_WIZ_DEVICE_CODE` | `0` | `1` adds `--use-device-code --no-browser` |
| `HARNESS_WIZ_TIMEOUT` | `30m` | `--timeout` |
| `HARNESS_WIZ_BIN` | `wizcli` on PATH | path to a `wizcli` at `HARNESS_WIZ_VERSION` |

## Setting it up

Ask the person two questions, once, at setup:

> Wiz scans need a Wiz login on this machine. Use your own Wiz login in the
> browser when a scan starts, or a Wiz service account whose ID and secret you
> export in your shell?

Set `HARNESS_WIZ_DEVICE_CODE=1` for their own login. For a service account, tell
them to export `WIZ_CLIENT_ID` and `WIZ_CLIENT_SECRET` in the shell that runs
`har`.

> Scans from this machine can go to the Wiz portal, like the scans from your CI,
> or stay off it. Publish local scans?

Keep the default (off) when the answer is to keep them off or there is no answer.
Set `HARNESS_WIZ_PUBLISH=1` when they want them published.

## Running it like the repo's CI

When the repo already runs Wiz (`wizcli` in a workflow, a Jenkins or Buildkite
Wiz step), its CI decides how this stage is set up. This takes priority over any
general instruction to make the stage pass. Copy it into `.har/harness.env`:

| In CI | Setting |
|---|---|
| A pinned download, `downloads.wiz.io/v1/wizcli/<version>/...` | `HARNESS_WIZ_VERSION=<version>` |
| `latest` (most workflows) | keep the pinned default and move it when you choose to |
| `--policies` or `-p` | `HARNESS_WIZ_POLICIES` (comma separated, the same names) |
| `--disabled-scanners` | `HARNESS_WIZ_DISABLED_SCANNERS` |
| `--types` | `HARNESS_WIZ_TYPES` |
| `--projects` | `HARNESS_WIZ_PROJECTS` |
| `continue-on-error: true`, or the exit code ignored | `HARNESS_WIZ_REPORT_ONLY=1` |
| `--timeout` | `HARNESS_WIZ_TIMEOUT` |

Wiz CLI 0.x workflows (`wizcli auth --id ... --secret ...`, then
`wizcli dir scan --path .`, `wizcli iac scan`) map to the same settings. Wiz
CLI v1 needs v1 service account credentials. Tell the person when their CI still
uses 0.x credentials.

What this stage doesn't copy yet. Report it to the person when CI uses it:

- `scan container-image` and `docker scan` (image scans)
- `--diff-scan` and `--baseline-branches` (findings already on a base branch ignored)
- `--ignore-comments` and a `.wiz` configuration file elsewhere than the repo root

Report weak CI setups too, such as a Wiz step that never fails the build, a CI
that scans only on a schedule, or a `latest` download with no checksum check.

## Declining a finding

Ignore rules and policy changes are made in Wiz by whoever owns the policy, and
the next scan picks them up. Keep changes to the gate in Wiz, where the team can
see them.

## Not yet confirmed on a real tenant

The plugin was built against the Wiz CLI 1.89.0 binary and its help, without a
Wiz tenant. The binary itself confirmed the version line, the flags, "Not authenticated"
with exit 3 when no login is set, and exit 1 when Wiz rejects the login. The
result fields, the three verdicts and exit 4 for a BLOCK policy come from
published Wiz results and open-source Wiz integrations. The
device-code login is untested.
