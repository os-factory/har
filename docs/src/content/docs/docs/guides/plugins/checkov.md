---
title: "Checkov"
description: "Checkov infrastructure-as-code misconfiguration scan (Terraform, CloudFormation, Kubernetes, Helm, Dockerfile, GitHub Actions; offline)."
---

```bash
har env add-plugin checkov
```

This adds an `iac-scan` test stage that runs
[Checkov](https://github.com/bridgecrewio/checkov) on the agent work dir and
fails on misconfigured Terraform, CloudFormation, Kubernetes manifests, Helm
charts, Dockerfiles and GitHub Actions workflows. It runs offline: no Prisma
Cloud or Bridgecrew API key, no update check, no remote modules or chart
dependencies. Without an API key Checkov has no severities, so every failed check
fails the stage; accept known findings with `#checkov:skip=<id>:<reason>`
comments or with `skip-check`, `soft-fail-on` or a baseline in `.checkov.yaml`.
When the repo already runs Checkov in CI, copy its setup.
`HARNESS_CHECKOV_DIRECTORY`, `HARNESS_CHECKOV_CONFIG` and
`HARNESS_CHECKOV_FRAMEWORKS` take what CI scans, `HARNESS_CHECKOV_ARGS` its other
options and `HARNESS_CHECKOV_VERSION` its Checkov release. A file, Helm chart or
kustomization Checkov did not scan fails the stage. It joins the `verify` line at
`quick`, so it runs on every verify. A repo without infrastructure files passes.

The stage uses `checkov` on PATH at the version set (`pipx install
checkov==3.4.15`) and otherwise runs the official `bridgecrew/checkov` Docker
image at that version with no network. It fails fast with an install hint when
neither is available.
Reports land in `.har/artifacts/iac-scan/`. Trivy's `vuln-scan` stage also finds
IaC misconfigurations: pick Checkov when infrastructure code is a main part of
the repo, Trivy when you mainly want dependency CVEs. See
`.har/stages/CHECKOV.md` after install for both.
