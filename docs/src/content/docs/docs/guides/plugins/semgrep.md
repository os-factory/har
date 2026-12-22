---
title: "Semgrep"
description: "Static analysis (SAST) with Semgrep — scans the session worktree for security findings."
---

```bash
har env add-plugin semgrep
```

This adds:

- a `sast` test stage that scans the session worktree with Semgrep;
- an adaptation guide (`.har/stages/SEMGREP.md`) covering rulesets and noise tuning;
- a CI workflow running the official `semgrep ci` recipe when `--with-ci` is passed (skipped by default).

The `semgrep` CLI itself is an external requirement (`pipx install semgrep`).
Reports (JSON + SARIF) land under `.har/artifacts/sast/`. Pin rulesets with
`HARNESS_SEMGREP_CONFIG` in `.har/harness.env` (default `auto`).

The local stage is the shift-left layer — findings block agents before merge.
For compliance evidence (e.g. Vanta's native Semgrep integration), set the
`SEMGREP_APP_TOKEN` secret so the CI workflow publishes to the Semgrep AppSec
Platform. Local runs are invisible to compliance platforms by design.
