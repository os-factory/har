# Nuclei template scan: authoring & adaptation guide

The `nuclei-scan` stage runs [Nuclei](https://github.com/projectdiscovery/nuclei)
against the agent slot's running app. Each Nuclei template describes one known
problem as a request and a matcher: an exposed `.env` or `.git/config`, a backup
file, a debug dashboard left on, a known CVE in a framework. Nuclei sends the
requests and reports every template that matches.

The requests are real (they ask for files and admin pages the app should not
serve), so the stage only scans the app in the slot, on this machine.

## Requirements

- **nuclei on PATH, or Docker running.** The Nuclei release is
  `HARNESS_NUCLEI_VERSION` (default `3.11.1`). With `nuclei` at that version on
  PATH (`brew install nuclei`, or a release binary from
  https://github.com/projectdiscovery/nuclei/releases) the stage runs it.
  Otherwise it runs `projectdiscovery/nuclei:v3.11.1` (about 350 MB, pulled on
  the first run) and says so when a `nuclei` at another version is on PATH. In
  Docker, Nuclei gets `HARNESS_NUCLEI_MEMORY_MB` megabytes (2048 by default,
  256 at least) and 2 CPUs. Running out fails the stage and names the setting.
  The default template selection peaked at about 160 MB, and every HTTP template
  of a release (about 6,600) at about 1.5 GB.
- **The app up in the slot.** `har env launch <id>` starts it.
- **Network on the first run** to download the pinned templates release (about
  10 MB, see below).

## Running

```bash
./.har/stages/nuclei-scan.sh <agent-id>
```

Or via `har env verify <agent-id> --full`. The default template selection takes
about 30 seconds on a small app.

## What it scans

`HARNESS_NUCLEI_TARGET` when set (in `.har/harness.env` or the slot env), otherwise the
first of `http://localhost:$FE_PORT` and `http://localhost:$API_PORT` that
answers. With no app up the stage reports an error naming the ports it tried.

`HARNESS_NUCLEI_TARGET` must be on this machine: `http://localhost`, `127.0.0.1` or
`[::1]`, with any port and path. Any other host is an `error`, so a scan never
reaches a staging or production environment from an agent session. Scan those
from your own pipeline.

In Docker, nuclei uses the host network on Linux; elsewhere (Docker Desktop)
`localhost` is rewritten to `host.docker.internal`.

## Templates

Templates come from a pinned release of
[nuclei-templates](https://github.com/projectdiscovery/nuclei-templates),
`HARNESS_NUCLEI_TEMPLATES_VERSION` (default `v10.5.4`). The stage downloads it once to
`~/.cache/har/nuclei-templates/<version>/` and never updates it on its own, so
two runs of the same code give the same result. Every result records
`templates_version` and `nuclei_version`. To move to a newer release, set
`HARNESS_NUCLEI_TEMPLATES_VERSION` in `.har/harness.env` and review what new findings it
brings.

Which templates run is set in `.nuclei/config.yaml`, Nuclei's own flags file
(any `nuclei` flag in its long form, without the dash), or in the file
`HARNESS_NUCLEI_CONFIG` names, relative to the repo root. The shipped file runs:

- `http/exposures/`: config files, backups, logs, keys and tokens the app serves;
- `http/misconfiguration/`: debug pages, open dashboards, directory listings and
  other settings that should be off.

Add folders such as `http/cves/` or `http/technologies/`, single template files,
or tags (`tags: [spring, node]`). Your own templates live in the repo, for example
`.nuclei/templates/`, and are listed by path relative to the repo root:

```yaml
templates:
  - http/exposures/
  - http/misconfiguration/
  - .nuclei/templates/
```

`HARNESS_NUCLEI_ARGS` adds Nuclei flags on top of the config file, the way a
workflow's `args:` does, for example
`HARNESS_NUCLEI_ARGS="-tags exposure,config -s medium,high,critical"`. It takes
template selection (`-t`, `-w`, `-tags`, `-etags`, `-id`, `-eid`, `-em`, `-s`,
`-es`, `-pt`, `-tc`, `-it`, `-et`, `-itags`) and request options (`-rl`, `-c`,
`-bs`, `-timeout`, `-retries`, `-H`, `-var`, `-as`). Values may not contain
spaces. Template paths stay inside the repo or the pinned release. The stage
refuses any other flag, since it sets the target, the output and the network
options itself.

The config file's `templates:` list still applies when `HARNESS_NUCLEI_ARGS`
is set, so flags such as `-s` or `-pt` pick from the folders it lists. With no
`templates:` list and no `-t`, `-w`, `-tags` or `-id`, Nuclei runs every
template of the release that the other flags allow. Without a config file and
without template selection in `HARNESS_NUCLEI_ARGS`, the stage runs the same
two folders.

Nuclei's own exclusions of the release (`.nuclei-ignore`: `dos`, `fuzz`,
`bruteforce` and templates with weak matchers) apply. Templates that need
out-of-band callbacks (interactsh) do not run.

## Choosing what fails

Every finding has a severity: `info`, `low`, `medium`, `high` or `critical`.
Findings at or above `HARNESS_NUCLEI_SEVERITY` (default `medium`) fail the stage; the rest
are reported as `WARN` and pass. Set it in `.har/harness.env`:

```bash
HARNESS_NUCLEI_SEVERITY=high
```

`HARNESS_NUCLEI_REPORT_ONLY=1` keeps every finding in the report and passes,
with a `note` giving the number that did not fail it. That matches a CI where
Nuclei never blocks.

## Accepting known findings

List the finding in `.nuclei/config.yaml` under `exclude-matchers`, with the
reason next to it:

```yaml
exclude-matchers:
  - git-config                              # the whole template
  - http-missing-security-headers:x-frame-options   # one matcher of a template
```

The template still runs; matching results are dropped. Use `exclude-id` instead
to skip a template entirely. Template ids and matcher names are in each finding
(`template`, `matcher`) and in `report.jsonl`.

## Output

| Path | Contents |
|------|----------|
| `.har/artifacts/nuclei-scan/report.jsonl` | Nuclei findings, one JSON object per line |
| `.har/artifacts/nuclei-scan/nuclei.log` | Nuclei's console output |
| `.har/artifacts/nuclei-scan/config.yaml` | The `.nuclei/config.yaml` the scan used |

Stage JSON: `status` (`pass`, `fail`, `error`), `target`, `nuclei_version`,
`templates_version`, `fail_on`, `config`, `args`, `online`, `report_only`,
`note`, `templates_run`, `fail_count`, `warn_count`, `findings` (`level`,
`template`, `matcher`, `name`, `severity`, `path`) and `warnings`.

When the app stops answering during the scan, Nuclei skips the rest of it and
still reports success. The stage reports that as an `error`, because the results
are incomplete.

## Network

The scan only talks to the target, which is always this machine:

- `-ni`: no interactsh callbacks to outside servers, unless
  `HARNESS_NUCLEI_ONLINE=1` (see below);
- `-dr`: redirects are not followed, so the app cannot send a request elsewhere;
- `-duc`: no update checks.

The only other traffic is the image pull and the one-time templates download from
github.com. Nuclei runs with a config folder and home of its own under the
artifacts folder, so it leaves your own Nuclei setup alone.

## Running it like the repo's CI

When the repo already runs Nuclei (`projectdiscovery/nuclei-action`, or
`nuclei` in a workflow step), its CI decides how this stage is set up. This
takes priority over any general instruction to make the stage pass. CI scans a
deployed URL and this stage scans the slot's app, so copy the template
selection and the rules, and leave the target to the stage. Copy the rest into
`.har/harness.env`:

| In CI | Setting |
|---|---|
| The action's `version:` (it installs the latest release when unset; the run's log names the one it got) | `HARNESS_NUCLEI_VERSION=3.11.1` |
| `config-path:` | `HARNESS_NUCLEI_CONFIG=.github/nuclei.yaml` |
| An inline `config:` block | Write it to `.nuclei/config.yaml` |
| `args:` or the command's flags, without `-u`, `-l` and output flags | `HARNESS_NUCLEI_ARGS="-tags exposure -s high,critical"` |
| Flags that pick no templates (no `-t`, `-w`, `-tags` or `-id`), so CI runs every template of the release that passes them | Also delete the `templates:` list from `.nuclei/config.yaml` |
| The templates release (CI downloads the latest one on each run) | `HARNESS_NUCLEI_TEMPLATES_VERSION`, kept pinned. Move it when you choose to |
| Results only printed or uploaded as an artifact (Nuclei exits 0 on findings, so the job never fails on them) | `HARNESS_NUCLEI_REPORT_ONLY=1` |
| Nuclei with `continue-on-error: true`, then a later step that fails the job on the report's findings | `HARNESS_NUCLEI_SEVERITY` at the lowest severity that step fails on |
| Results uploaded to GitHub code scanning (`-se`, then `upload-sarif`) | `HARNESS_NUCLEI_SEVERITY` at the level the team blocks on (GitHub's check fails at high by default) |

Nuclei in CI calls ProjectDiscovery's interactsh servers for templates that
detect blind issues, unless the workflow passes `-ni`. This stage leaves them
off. When CI uses them, tell the person once, at setup, what that sends and ask:

> Some Nuclei templates detect blind issues by having the app call back to
> ProjectDiscovery's public interactsh servers (oast.pro and others), as your CI
> does. Turning that on sends each such template's callback address through
> your app to those servers. Keep the scan on this machine, or turn callbacks
> on?

Keep the default when the answer is to keep it on this machine or there is no
answer. Set `HARNESS_NUCLEI_ONLINE=1` when they turn callbacks on.

Report to the person, without changing it, any CI setup that looks weak, such
as a scan of a URL that is not the app this repo builds, results nobody reads,
or a template selection limited to `info`. When the repo doesn't run Nuclei,
keep the defaults.
