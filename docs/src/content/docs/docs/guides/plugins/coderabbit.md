---
title: "CodeRabbit code review"
description: "CodeRabbit code review of the slot's diff (coderabbit review --agent); fails when the review is incomplete or has a finding at or above the gate that is not declined."
---

```bash
har env add-plugin coderabbit
```

This adds a `code-review` test stage (tier `full`) that runs a
[CodeRabbit CLI](https://docs.coderabbit.ai/cli) review of the slot's diff on
every `har env verify --full`:

```bash
coderabbit review --agent --base-commit <slot base> --include-untracked
```

The review covers everything since the slot's base commit, uncommitted and new
files included. The stage fails when the CLI is missing or not signed in (it
checks `coderabbit auth status` first, so it never waits on a browser login),
when the review is incomplete (an error, a sign-in or payment prompt, no
`complete` event, a failed outcome, unreviewed files or the time limit), or
when a finding at or above `HARNESS_CODERABBIT_GATE` (default `major`) is not declined
with a reason in `.har/artifacts/code-review/declined.json`. It writes
`review.ndjson`, `findings.json` and `report.md` in the work dir. With no
changes in the session it skips and passes without calling CodeRabbit.

Install the CLI with `curl -fsSL https://cli.coderabbit.ai/install.sh | sh` (or
`brew install coderabbit`) and sign in with `coderabbit auth login`, or save an
Agentic API key with `coderabbit auth login --api-key <key>`. To review without
a saved sign-in (CI, fresh machines), export `CODERABBIT_API_KEY`: the stage
passes it to `coderabbit review --api-key` and masks it in its output. EU
accounts also set `HARNESS_CODERABBIT_REGION=eu` in `.har/harness.env`, where
`HARNESS_CODERABBIT_GATE`, `HARNESS_CODERABBIT_TIMEOUT_MS` and
`HARNESS_CODERABBIT_BIN` go too. Each run uploads the diff to
CodeRabbit, where a model reviews it, and uses the organization's review
allowance. The review is a remote analysis, so the stage has `"reuse": false`.
See `.har/stages/CODERABBIT.md` after install.
