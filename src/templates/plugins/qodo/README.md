# Qodo local review plugin

Installs a `local-review` stage that runs [Qodo](https://docs.qodo.ai/agentic-toolbox/agentic-toolbox-codebase-review-skill)
`qodo review` on the agent work dir. Findings are verify evidence. An
`action_required` finding fails the stage.

```bash
har env add-plugin qodo
```

What it adds:

- `.har/stages/local-review.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/local-review.cjs`, the result classifier
- `.har/stages/QODO.md`, the adaptation guide

It needs the Qodo Agentic Toolbox CLI 2.0.0 or newer (`curl -fsSL https://get.qodo.ai | sh`)
and a signed-in Qodo account (`qodo login`). Node.js 20 or newer. No package.json changes.

The CLI sends the local diff, and `.qodo/session-context.json` when that file
exists, to Qodo's review engine. `HARNESS_QODO_SKIP=1` in `.har/harness.env`
passes the stage without sending anything. The review service can change its
mind without a code change, so the stage has `"reuse": false`: a line gate
always runs it.

Run it:

```bash
./.har/stages/local-review.sh 1
```

The raw result lands in `.har/artifacts/local-review/review.json`. See
`.har/stages/QODO.md` for the base, effort, severities and context file.
