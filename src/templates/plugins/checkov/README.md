# Checkov plugin

Installs an `iac-scan` stage that runs [Checkov](https://github.com/bridgecrewio/checkov)
on the agent work dir, so misconfigured Terraform, CloudFormation, Kubernetes,
Helm, Dockerfiles and GitHub Actions workflows fail verification before they
reach the default branch. It runs offline, with no Prisma Cloud or Bridgecrew
API key.

```bash
har env add-plugin checkov
```

What it adds:

- `.har/stages/iac-scan.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `quick`, or to `verificationStages` in a harness that still has it)
- `.har/stages/CHECKOV.md`, the adaptation guide

It needs the `checkov` CLI on PATH (`pipx install checkov`, `pip install checkov`,
`brew install checkov`) or a running Docker daemon (the stage then runs the
`bridgecrew/checkov` image with no network). No package.json changes.

Run it:

```bash
./.har/stages/iac-scan.sh 1
```

Findings land in `.har/artifacts/iac-scan/report.json`. Every failed check fails
the stage; accept known findings with `#checkov:skip=` comments or in
`.checkov.yaml`. See `.har/stages/CHECKOV.md` for the details, and for when to
pick Checkov or the Trivy plugin.
