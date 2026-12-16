# coderabbit plugin

Makes a [CodeRabbit CLI](https://docs.coderabbit.ai/cli) review of the session
part of `har env verify --full`, and writes the result as verify evidence:
`report.md` (a summary and findings table) and `report.json`.

```bash
har env add-plugin coderabbit
curl -fsSL https://cli.coderabbit.ai/install.sh | sh   # or: brew install coderabbit
coderabbit auth login
har env launch 1
```

From then on the agent is reminded at every launch to:

1. run `har env run-stage 1 code-review` when the change is done, then run the
   `coderabbit review --agent ...` command it prints in the work dir;
2. fix findings at or above the gate and review again, or decline them with a
   reason in `.har/artifacts/code-review/declined.json`.

- One stage, `code-review` (kind `custom`, tier `full`). No core logic, no
  CodeRabbit-specific MCP tool. HAR never calls a model: the agent runs
  CodeRabbit, and the stage checks the saved review.
- Fails when the review is missing, older than the latest change, incomplete,
  or has an undeclined finding at or above `CODE_REVIEW_GATE` (default `major`).
- The review lives outside the tracked files, so the stage has
  `"reuse": false`: a line gate always runs it, never "already passed on this tree".
- The agent's CodeRabbit run uploads the diff to CodeRabbit and uses review
  allowance. HAR itself sends nothing to CodeRabbit.
- Only produces evidence. It never opens, edits or comments on a PR, and
  doesn't tell the agent to.

Full guide: `.har/stages/CODERABBIT.md`.
