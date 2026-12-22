---
title: "Nuclei"
description: "Nuclei template scan of the slot's running app (exposed files and misconfigurations by default)."
---

```bash
har env add-plugin nuclei
```

This adds:

- a `nuclei-scan` test stage that runs [Nuclei](https://github.com/projectdiscovery/nuclei)
  templates against the slot's running app: exposed files (`.env`, `.git/config`,
  backups, logs), debug pages and other misconfigurations. The requests are real,
  so it only scans an app on this machine. It joins the `verify` line at `full`;
- a `.nuclei/config.yaml` (Nuclei's own flags file) that picks the templates and
  lists accepted findings under `exclude-matchers` (skipped if the repo already
  has one).

Templates come from a pinned
[nuclei-templates](https://github.com/projectdiscovery/nuclei-templates) release
(`HARNESS_NUCLEI_TEMPLATES_VERSION`, default `v10.5.4`), downloaded once to
`~/.cache/har/nuclei-templates/`, so a scan gives the same result until you move
the pin. Every result records the template and engine versions. Findings at or
above `HARNESS_NUCLEI_SEVERITY` (default `medium`) fail the stage; lower ones are reported.

The stage uses `nuclei` on PATH at `HARNESS_NUCLEI_VERSION` (default `3.11.1`)
and otherwise runs that release's official `projectdiscovery/nuclei` Docker
image, with 2 GB of memory (`HARNESS_NUCLEI_MEMORY_MB`) and 2 CPUs. It scans `HARNESS_NUCLEI_TARGET` when set,
otherwise the first slot port that answers (`FE_PORT`, then `API_PORT`), and
refuses any host that is not `localhost`, `127.0.0.1` or `[::1]`. Nuclei runs
with no interactsh callbacks, no redirects and no update checks. Reports land in
`.har/artifacts/nuclei-scan/`. See `.har/stages/NUCLEI.md` after install for
choosing templates and accepting findings.

When the repo already runs Nuclei in CI, the stage is set up to match it: its
Nuclei version, config file (`HARNESS_NUCLEI_CONFIG`), template flags
(`HARNESS_NUCLEI_ARGS`) and whether findings block
(`HARNESS_NUCLEI_REPORT_ONLY`). Interactsh callbacks stay off unless the
person turns them on at setup (`HARNESS_NUCLEI_ONLINE=1`).
