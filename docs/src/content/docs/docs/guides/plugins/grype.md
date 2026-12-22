---
title: "Grype"
description: "Grype dependency vulnerability scan (lockfiles and installed packages in the work dir)."
---

```bash
har env add-plugin grype
```

This adds a `grype-scan` test stage that runs
[Grype](https://github.com/anchore/grype) on the agent work dir and fails on
dependencies with known vulnerabilities, from lockfiles and installed packages
(`node_modules`, site-packages, jars). High and critical findings fail it; set
`HARNESS_GRYPE_SEVERITY` in `.har/harness.env` to change the threshold. Accept a
known finding with an ignore rule and a reason in `.grype.yaml`. It joins the
`verify` line at `quick`, so it runs on every verify.

The stage uses `grype` on PATH at the version in `HARNESS_GRYPE_VERSION`
(default 0.122.1) and otherwise runs the official `anchore/grype` Docker image
at that version. It fails fast with an install hint when neither is available. Grype's vulnerability database (about 240 MB to download,
4 GB on disk) lives in `~/.cache/har/grype`, shared by every slot, and is
refreshed when a newer build is out; the result records its build date. Reports
land in `.har/artifacts/grype-scan/`. `har onboard` adds it when the
repository has a `.grype.yaml`.

Grype or [Trivy](/docs/guides/plugins/trivy/): both scan dependencies. Grype runs on every verify and
needs only Docker; Trivy runs on `verify --full`, needs the `trivy` binary and
also checks infrastructure as code. See `.har/stages/GRYPE.md` after install.

When the repo already runs Grype in CI, the setup copies it. The release goes in
`HARNESS_GRYPE_VERSION`, the threshold in `HARNESS_GRYPE_SEVERITY` (the
`anchore/scan-action` default is `medium`), the folder in `HARNESS_GRYPE_PATH`
and options such as `--only-fixed` in `HARNESS_GRYPE_ARGS`.
