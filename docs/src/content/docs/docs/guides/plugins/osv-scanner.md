---
title: "OSV-Scanner"
description: "OSV-Scanner dependency vulnerability scan (every lockfile in the work dir)."
---

```bash
har env add-plugin osv-scanner
```

This adds a `dependency-scan` test stage that runs
[OSV-Scanner](https://github.com/google/osv-scanner) on every lockfile in the
agent work dir and checks it against the [OSV database](https://osv.dev). Every
finding fails it by default; set `HARNESS_OSV_SEVERITY` (`low`, `medium`, `high`
or `critical`, by CVSS score) in `.har/harness.env` to change the threshold, and
accept a vulnerability with a reason in the tool's own `osv-scanner.toml`. A repo
with no lockfile passes. It joins the `verify` line at `quick`, so it runs on
every verify. Onboarding adds it when the repo has an `osv-scanner.toml`.

The stage uses `osv-scanner` on PATH at the version in `HARNESS_OSV_VERSION`
(default 2.8.0) and otherwise runs the official `ghcr.io/google/osv-scanner`
Docker image at that version. It fails fast with an install hint when neither is
available. It sends package names and versions
to osv.dev, so it needs internet; `HARNESS_OSV_OFFLINE=1` matches against a
local copy of the database instead. Reports land in `.har/artifacts/dependency-scan/`.

OSV-Scanner and Trivy both check lockfiles. OSV-Scanner checks dependencies only,
on every verify, and fails on any finding, or with `HARNESS_OSV_BASE` on what the
branch adds like GitHub's dependency review, so
pick it when pull requests are gated by dependency review. Trivy runs on full
verify and also checks Terraform, Dockerfiles and Kubernetes manifests. See
`.har/stages/OSV-SCANNER.md` after install for accepting vulnerabilities,
offline mode and running both.

When the repo already runs OSV-Scanner in CI, the setup copies it. The scan
arguments go in `HARNESS_OSV_ARGS`, the release in `HARNESS_OSV_VERSION`, and
`HARNESS_OSV_BASE` makes the stage fail only on vulnerabilities the branch adds,
as OSV-Scanner's workflow for pull requests does.
