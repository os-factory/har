# Bandit plugin

Installs a `python-sast` stage that runs [Bandit](https://github.com/PyCQA/bandit)
on every Python file in the agent work dir, so common Python security mistakes
(shell injection, unsafe deserialization, weak hashes, hardcoded secrets) fail
verification before they reach the default branch.

```bash
har env add-plugin bandit
```

What it adds:

- `.har/stages/python-sast.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/BANDIT.md`, the adaptation guide

It needs the `bandit` binary on PATH (`pipx install bandit`) or a running Docker
daemon (the stage then installs a pinned Bandit once into `~/.cache/har/bandit`
and runs it in the official `python` image). No package.json changes.

Run it:

```bash
./.har/stages/python-sast.sh 1
```

Findings land in `.har/artifacts/python-sast/report.json`. Findings of medium
severity and medium confidence or above fail the stage by default; set
`HARNESS_BANDIT_SEVERITY` and `HARNESS_BANDIT_CONFIDENCE` in `.har/harness.env`
to change that. See `.har/stages/BANDIT.md` for accepting known findings.
