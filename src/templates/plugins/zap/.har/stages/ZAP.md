# OWASP ZAP baseline: authoring & adaptation guide

The `dast` stage runs the [ZAP baseline scan](https://www.zaproxy.org/docs/docker/baseline-scan/)
against the agent slot's running app. ZAP spiders the app for `ZAP_MINUTES`
(default 1) and runs its passive rules on every response. Passive means no
attack payloads: ZAP judges the responses the crawl gets.

The crawl itself requests every page it finds and submits every form, filled with
sample values. That is how ZAP reaches the error pages a bad input produces, where
stack traces and debug messages leak. With `ZAP_AJAX=1` the browser crawler also
clicks buttons and types into fields. So a scan creates and changes data in the
app: fine for the slot's own throwaway data, which is why the stage only scans the
app in the slot (see below).

## Requirements

- **Docker running.** The stage runs `ghcr.io/zaproxy/zaproxy:2.17.1`. The first
  run pulls the image (about 3.4 GB). Pin another tag with `ZAP_IMAGE` in
  `.har/harness.env`, for example a mirror on an internal registry.
- **The app up in the slot.** `har env launch <id>` starts it.

## Running

```bash
./.har/stages/dast.sh <agent-id>
```

Or via `har env verify <agent-id> --full`.

## What it scans

`ZAP_TARGET` when set (in `.har/harness.env` or the slot env), otherwise the first
of `http://localhost:$FE_PORT` and `http://localhost:$API_PORT` that answers. With
no app up the stage reports an error naming the ports it tried.

`ZAP_TARGET` must be on this machine: `http://localhost`, `127.0.0.1` or `[::1]`,
with any port and path. Any other host is an `error`, so a scan never reaches a
staging or production environment from an agent session. Scan those from your
own pipeline.

ZAP runs in a container. On Linux it uses the host network so it can reach an
app bound to localhost; elsewhere (Docker Desktop) `localhost` is rewritten to
`host.docker.internal`. On the host network the proxy port is on this machine.
The stage picks a free port and retries once when the bind loses a race. If ZAP
exits while starting, the stage reports that within a second or two.

## JavaScript apps (React, Angular, Vue, ...)

ZAP's default crawler follows plain links and does not run JavaScript. On a
single-page app it only sees the page shell, so the scan passes without having
looked at most of the app. When ZAP detects this (rule 10109, "Modern Web
Application"), the stage passes with a warning that says so.

Set `ZAP_AJAX=1` in `.har/harness.env` to crawl with a headless browser as well.
It reaches routes and API calls that only exist once JavaScript runs, and takes
minutes instead of seconds (about 1.5 minutes on OWASP Juice Shop, against 30
seconds without it). The browser crawl is time-boxed by `ZAP_MINUTES`, so two
runs can reach different pages; raise it for larger apps.

## Choosing what fails

`.zap/rules.tsv` uses ZAP's own format (the same file `zaproxy/action-baseline`
reads): one rule per line, `<id><TAB><FAIL|WARN|INFO|IGNORE><TAB>(name)`.

- `FAIL` fails the stage, whatever the finding's risk (10024 is informational).
- `WARN` and `INFO` are reported in the stage output and the report, and pass.
- `IGNORE` leaves the rule out of the stage output.
- Rules not listed are `WARN`, or `INFO` for informational findings.

The stage judges ZAP's `report.json` against this file itself. ZAP's own summary
skips informational findings, even ones set to `FAIL`.

The shipped file fails only on findings that are bugs in any environment: stack
traces and debug errors in responses (90022, 10023), sensitive data in URLs
(10024), PII (10062) and scripts from known-malicious hosts (10115). Header and
cookie rules (CSP, clickjacking, HttpOnly, SameSite) stay `WARN`, because local
dev servers often differ from production there. Session ID in URL (3) stays
`WARN` too: it matches Socket.IO's `sid` connection parameter on every app that
uses it. Move a
rule to `FAIL` once the app passes it.

Rule ids and names are listed at https://www.zaproxy.org/docs/alerts/ (the baseline
runs the passive ones). Each finding in `zap.log` and the report also shows its id.

## Output

| Path | Contents |
|------|----------|
| `.har/artifacts/dast/report.html` | ZAP HTML report |
| `.har/artifacts/dast/report.json` | ZAP JSON report |
| `.har/artifacts/dast/zap.log` | Baseline script output, plus `zap.out` when startup is aborted |
| `.har/artifacts/dast/zap.out` | ZAP's own log. A proxy bind failure shows up here while ZAP is still starting |
| `.har/artifacts/dast/rules.tsv` | The rules the scan used |

Stage JSON: `status` (`pass`, `fail`, `error`), `target`, `fail_count`,
`warn_count`, `alerts` (`level`, `rule`, `name`, `risk`, `count`) and `warnings`.

## Network

The scan only talks to the target's host, which is always this machine. Requests to any other host, such as an
outside link the browser crawler follows or a CDN script, go to an upstream proxy
that does not exist, so ZAP answers them with a 502 itself (`zap_hooks.py` in the
artifacts folder). ZAP runs with `-silent`, so it makes no update, add-on or news
calls. The only other traffic is the image pull.

## Deeper scans

The baseline is passive. ZAP's full scan (`zap-full-scan.py`) and API scan
(`zap-api-scan.py`) send attacks and take much longer; run them as your own stage
against a disposable environment if you need them.
