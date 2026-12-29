---
title: "Kubescape"
description: "Kubescape posture scan of the slot's Kubernetes manifests, Helm charts and Kustomize folders"
---

```bash
har env add-plugin kubescape
```

This adds a `k8s-posture` test stage that runs
[Kubescape](https://github.com/kubescape/kubescape) on the Kubernetes files in
the agent work dir. It scans the files, folders and globs in
`HARNESS_KUBESCAPE_FILES` (default `.`), rendering Helm charts and Kustomize
folders as Kubescape does, against the frameworks in
`HARNESS_KUBESCAPE_FRAMEWORKS` (default `all`, as `kubescape/github-action`) or
the controls in `HARNESS_KUBESCAPE_CONTROLS`. It fails when a failed control
reaches `HARNESS_KUBESCAPE_SEVERITY_THRESHOLD` (default `high`, as the action)
or the compliance score drops below `HARNESS_KUBESCAPE_COMPLIANCE_THRESHOLD`.
`HARNESS_KUBESCAPE_ARGS` takes CI's other options, such as `--exceptions`,
`--controls-config`, `--controls-version` and `--exclude-path`. It joins the
`verify` line at `quick`.

The stage runs the release `HARNESS_KUBESCAPE_VERSION` names (default 4.0.23),
a `kubescape` on PATH or at `HARNESS_KUBESCAPE_BIN` when it is that version,
and otherwise that release downloaded once into `~/.cache/har/kubescape` and
checked against the SHA-256 the release's `checksums.sha256` lists
(`HARNESS_KUBESCAPE_SHA256` pins another). Kubescape downloads the framework
and control definitions it scans with, and results stay on this machine.
Reports land in `.har/artifacts/k8s-posture/`. See `.har/stages/KUBESCAPE.md`
after install.
