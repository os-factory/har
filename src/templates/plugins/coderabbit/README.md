# coderabbit plugin

Runs a [CodeRabbit CLI](https://docs.coderabbit.ai/cli) review of the slot's
diff on every `har env verify --full`, and writes the result as verify
evidence: `report.md` (a summary and findings table), `findings.json` and the
raw `review.ndjson`.

```bash
har env add-plugin coderabbit
curl -fsSL https://cli.coderabbit.ai/install.sh | sh   # or: brew install coderabbit
coderabbit auth login       # or save an API key: coderabbit auth login --api-key <key>
har env launch 1
./.har/stages/code-review.sh 1
```

- One stage, `code-review` (kind `test`, tier `full`). It runs
  `coderabbit review --agent --base-commit <slot base> --include-untracked`
  in the work dir. No core logic, no CodeRabbit-specific MCP tool.
- Sign in once, or export `CODERABBIT_API_KEY` (an Agentic API key) to review
  without a saved sign-in, for example in CI. EU accounts also set
  `HARNESS_CODERABBIT_REGION=eu` in `.har/harness.env`.
- Fails when the CLI is missing or not signed in, the review is incomplete,
  or a finding at or above `HARNESS_CODERABBIT_GATE` (default `major`) is not
  declined with a reason in `.har/artifacts/code-review/declined.json`.
- Skips and passes when the session has no changes.
- The review is a remote analysis, so the stage has `"reuse": false`: a line
  gate always runs it, never "already passed on this tree".
- Each run uploads the diff to CodeRabbit and uses review allowance.
- Only produces evidence. It never comments on or edits a PR.

Full guide: `.har/stages/CODERABBIT.md`.
