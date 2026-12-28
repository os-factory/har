---
title: "Bandit"
description: "Bandit Python security lint (the Python files under HARNESS_BANDIT_PATHS)."
---

```bash
har env add-plugin bandit
```

This adds a `python-sast` test stage that runs
[Bandit](https://github.com/PyCQA/bandit) on the Python files in the agent work
dir (new files included, `.gitignore` respected). A finding fails it when its
severity and confidence both reach medium; set `HARNESS_BANDIT_SEVERITY` and
`HARNESS_BANDIT_CONFIDENCE` in `.har/harness.env` to change the thresholds.
Accept known findings with `# nosec B<id>` on the line, or with `skips` and
`exclude_dirs` in `.bandit`, `bandit.yaml` or `[tool.bandit]` in `pyproject.toml`.
When the repo already runs Bandit in CI, copy its setup.
`HARNESS_BANDIT_PATHS` takes the folders CI scans, `HARNESS_BANDIT_CONFIG` and
`HARNESS_BANDIT_ARGS` its config file and options, and `HARNESS_BANDIT_VERSION`
and `HARNESS_BANDIT_PYTHON` the Bandit and Python versions. A file Bandit can't
check fails the stage. A repository with no Python passes. It joins the `verify` line at `quick`, so it
runs on every verify.

The stage uses `bandit` on PATH at the version set (`pipx install bandit==1.9.4`)
and otherwise installs that Bandit once into `~/.cache/har/bandit` and runs it in
the official `python:3.14-slim` Docker image (`HARNESS_BANDIT_PYTHON` picks
another). It fails fast with an install hint when neither
is available. Reports land in `.har/artifacts/python-sast/`.

Bandit overlaps with the Python rules of the Semgrep plugin. Pick Bandit for a
Python repository that wants a small offline check with no account or rule
downloads, and Semgrep for several languages, custom rules or taint rules. See
`.har/stages/BANDIT.md` after install for both.
