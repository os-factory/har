# Nuclei plugin

Adds a `nuclei-scan` stage that runs [Nuclei](https://github.com/projectdiscovery/nuclei)
templates against the agent slot's running app, so agents see exposed files
(`.env`, `.git/config`, backups, logs), debug pages and other misconfigurations
before the change lands.

```bash
har env add-plugin nuclei
```

## What this installs

| File | Purpose |
|------|---------|
| `.har/stages/nuclei-scan.sh` | Stage runner: finds the slot's app, runs nuclei, writes the reports |
| `.har/stages/NUCLEI.md` | Adaptation guide: target, templates, threshold, accepted findings |
| `.nuclei/config.yaml` | Which templates run and which findings are accepted (only when the repo has none) |

Full verify (`verify --full`) runs the stage. Reports land in
`.har/artifacts/nuclei-scan/` (`report.jsonl`, `nuclei.log`).

External requirement: `nuclei` on PATH, or Docker (the stage then runs
`projectdiscovery/nuclei:v3.11.1`). Templates come from a pinned
nuclei-templates release (`NUCLEI_TEMPLATES_VERSION`, default `v10.5.4`),
downloaded once to `~/.cache/har/nuclei-templates/`. Findings at or above
`NUCLEI_FAIL_ON` (default `medium`) fail the stage. It only scans an app on this
machine (`localhost`), with no out-of-band callbacks and no redirects followed.
