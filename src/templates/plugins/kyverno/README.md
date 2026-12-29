# Kyverno plugin

Adds a `kyverno-check` stage that runs the [Kyverno](https://kyverno.io) CLI on
the agent's work dir the way the repo's CI runs it: `kyverno test` on the
repo's `kyverno-test.yaml` folders, and `kyverno apply` of its policies to its
manifests when those paths are set. A test that gets another result than
expected, or a manifest that breaks a policy, fails the stage.

```bash
har env add-plugin kyverno
```

Test folders are found on their own (`HARNESS_KYVERNO_TESTS` picks others). Set
`HARNESS_KYVERNO_POLICIES` and `HARNESS_KYVERNO_RESOURCES` in `.har/harness.env`
for the apply step. The stage downloads the Kyverno release
`HARNESS_KYVERNO_VERSION` names (default 1.19.2, the last that runs
`kyverno.io/v1` ClusterPolicy) once and checks its SHA-256. See
`.har/stages/KYVERNO.md` after install.
