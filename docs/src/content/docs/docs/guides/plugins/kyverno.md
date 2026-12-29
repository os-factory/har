---
title: "Kyverno"
description: "Kyverno policy tests (kyverno test on the repo's kyverno-test.yaml folders) and, when set, kyverno apply of its policies to its manifests"
---

```bash
har env add-plugin kyverno
```

This adds a `kyverno-check` test stage that runs the
[Kyverno](https://kyverno.io) CLI on the agent work dir the way the repo's CI
runs it. Kyverno is a Kubernetes policy engine with policies written in YAML.
The stage runs `kyverno test` on every folder holding a `kyverno-test.yaml`, so
a policy change that gives a sample resource another result than its test
expects fails. When `HARNESS_KYVERNO_POLICIES` and `HARNESS_KYVERNO_RESOURCES`
name the paths CI passes to `kyverno apply`, it also applies the policies to
the repo's manifests and fails on a manifest that breaks one.
`HARNESS_KYVERNO_TESTS` picks other test folders, and `HARNESS_KYVERNO_TEST_ARGS`
and `HARNESS_KYVERNO_APPLY_ARGS` take CI's options. It joins the `verify` line
at `quick`.

The stage runs the release `HARNESS_KYVERNO_VERSION` names (default 1.19.2, the
last release that runs the classic `kyverno.io/v1` ClusterPolicy; 1.20 refuses
it), a `kyverno` on PATH or at `HARNESS_KYVERNO_BIN` when it is that version,
and otherwise that release downloaded once into `~/.cache/har/kyverno` and
checked against the SHA-256 the release's `checksums.txt` lists
(`HARNESS_KYVERNO_SHA256` pins another). Reports land in
`.har/artifacts/kyverno-check/`. See `.har/stages/KYVERNO.md` after install.
