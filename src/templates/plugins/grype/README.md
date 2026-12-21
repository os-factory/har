# Grype plugin

Installs a `grype-scan` stage that runs [Grype](https://github.com/anchore/grype)
on the agent work dir, so a dependency with a known vulnerability fails
verification before it reaches the default branch.

```bash
har env add-plugin grype
```

What it adds:

- `.har/stages/grype-scan.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/GRYPE.md`, the adaptation guide

It needs the `grype` binary on PATH (`brew install grype`) or a running Docker
daemon (the stage then runs the `anchore/grype` image). No package.json changes.

Run it:

```bash
./.har/stages/grype-scan.sh 1
```

The first run downloads Grype's vulnerability database (about 1 GB on disk) to
`~/.cache/har/grype`, shared by every slot and repo. Findings land in
`.har/artifacts/grype-scan/report.json`, with the database build date in the
stage result. High and critical findings fail the stage by default; set
`HARNESS_GRYPE_SEVERITY` in `.har/harness.env` to change that. Accept known
findings with ignore rules in `.grype.yaml`. See `.har/stages/GRYPE.md`.
