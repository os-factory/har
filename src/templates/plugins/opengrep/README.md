# OpenGrep plugin

Installs an `opengrep-scan` stage that runs
[OpenGrep](https://github.com/opengrep/opengrep), the open-source fork of
Semgrep's engine, on the agent work dir with the repo's own rules, so code that
breaks those rules (injection, unsafe calls, hardcoded secrets, team coding
rules) fails verification before it reaches the default branch.

```bash
har env add-plugin opengrep
```

What it adds:

- `.har/stages/opengrep-scan.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/OPENGREP.md`, the adaptation guide

Set `HARNESS_OPENGREP_CONFIG` in `.har/harness.env` to the `--config` values the
repo's CI passes. The stage uses an `opengrep` at the version
`HARNESS_OPENGREP_VERSION` names (default 2.2.0), or downloads that release once
into `~/.cache/har/opengrep` and checks its SHA-256 against the one GitHub
records for it.

Run it:

```bash
./.har/stages/opengrep-scan.sh 1
```

Findings land in `.har/artifacts/opengrep-scan/report.json`. OpenGrep's own exit
code decides pass or fail, so `nosemgrep` comments, `.semgrepignore` and the
CI's options count as they do in CI. When the repo already runs OpenGrep in CI,
copy its rules, paths, options and version with the `HARNESS_OPENGREP_*`
settings, including a rules repo CI checks out at a pinned ref. See
`.har/stages/OPENGREP.md` for accepting reviewed findings and for copying the CI
setup.
