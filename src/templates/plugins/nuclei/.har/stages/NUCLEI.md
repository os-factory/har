# Nuclei template scan: authoring & adaptation guide

The `nuclei-scan` stage runs [Nuclei](https://github.com/projectdiscovery/nuclei)
against the agent slot's running app. Each Nuclei template describes one known
problem as a request and a matcher: an exposed `.env` or `.git/config`, a backup
file, a debug dashboard left on, a known CVE in a framework. Nuclei sends the
requests and reports every template that matches.

The requests are real (they ask for files and admin pages the app should not
serve), so the stage only scans the app in the slot, on this machine.

## Requirements

- **nuclei on PATH, or Docker running.** With `nuclei` on PATH (`brew install
  nuclei`, or a release binary from
  https://github.com/projectdiscovery/nuclei/releases) the stage runs it.
  Otherwise it runs `projectdiscovery/nuclei:v3.11.1` (about 350 MB, pulled on
  the first run). Pin another tag with `NUCLEI_IMAGE` in `.har/harness.env`.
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

`NUCLEI_TARGET` when set (in `.har/harness.env` or the slot env), otherwise the
first of `http://localhost:$FE_PORT` and `http://localhost:$API_PORT` that
answers. With no app up the stage reports an error naming the ports it tried.

`NUCLEI_TARGET` must be on this machine: `http://localhost`, `127.0.0.1` or
`[::1]`, with any port and path. Any other host is an `error`, so a scan never
reaches a staging or production environment from an agent session. Scan those
from your own pipeline.

In Docker, nuclei uses the host network on Linux; elsewhere (Docker Desktop)
`localhost` is rewritten to `host.docker.internal`.

## Templates

Templates come from a pinned release of
[nuclei-templates](https://github.com/projectdiscovery/nuclei-templates),
`NUCLEI_TEMPLATES_VERSION` (default `v10.5.4`). The stage downloads it once to
`~/.cache/har/nuclei-templates/<version>/` and never updates it on its own, so
two runs of the same code give the same result. Every result records
`templates_version` and `nuclei_version`. To move to a newer release, set
`NUCLEI_TEMPLATES_VERSION` in `.har/harness.env` and review what new findings it
brings.

Which templates run is set in `.nuclei/config.yaml`, Nuclei's own flags file
(any `nuclei` flag in its long form, without the dash). The shipped file runs:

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

Without `.nuclei/config.yaml` the stage runs the same two folders.

Nuclei's own exclusions of the release (`.nuclei-ignore`: `dos`, `fuzz`,
`bruteforce` and templates with weak matchers) apply. Templates that need
out-of-band callbacks (interactsh) do not run.

## Choosing what fails

Every finding has a severity: `info`, `low`, `medium`, `high` or `critical`.
Findings at or above `NUCLEI_FAIL_ON` (default `medium`) fail the stage; the rest
are reported as `WARN` and pass. Set it in `.har/harness.env`:

```bash
NUCLEI_FAIL_ON=high
```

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
`templates_version`, `fail_on`, `templates_run`, `fail_count`, `warn_count`,
`findings` (`level`, `template`, `matcher`, `name`, `severity`, `path`) and
`warnings`.

When the app stops answering during the scan, Nuclei skips the rest of it and
still reports success. The stage reports that as an `error`, because the results
are incomplete.

## Network

The scan only talks to the target, which is always this machine:

- `-ni`: no interactsh callbacks to outside servers;
- `-dr`: redirects are not followed, so the app cannot send a request elsewhere;
- `-duc`: no update checks.

The only other traffic is the image pull and the one-time templates download from
github.com. Nuclei runs with a config folder and home of its own under the
artifacts folder, so it leaves your own Nuclei setup alone.
