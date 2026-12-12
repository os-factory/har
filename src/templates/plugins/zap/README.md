# OWASP ZAP plugin

Adds a `dast` stage that runs the [OWASP ZAP](https://www.zaproxy.org/) baseline
scan against the agent slot's running app, so agents see security problems that
only show up at runtime (missing or weak headers, unsafe cookies, stack traces on
error pages, information leaks) before the change lands.

```bash
har env add-plugin zap
```

## What this installs

| File | Purpose |
|------|---------|
| `.har/stages/dast.sh` | Stage runner: finds the slot's app, runs `zap-baseline.py` in Docker, writes the reports |
| `.har/stages/ZAP.md` | Adaptation guide: target, rules, timing |
| `.zap/rules.tsv` | Which ZAP rules fail the stage (only when the repo has none) |

Full verify (`verify --full`) runs the stage. Reports land in
`.har/artifacts/dast/` (`report.html`, `report.json`, `zap.log`).

External requirement: Docker. The first run pulls `ghcr.io/zaproxy/zaproxy`
(about 3.4 GB). The scan is passive and ZAP runs with `-silent`, so it sends no
attack traffic and makes no calls home. It only scans an app on this machine
(`localhost`) and submits no POST forms; with `ZAP_AJAX=1` the browser crawler
clicks through the app, which can change the slot's data.
