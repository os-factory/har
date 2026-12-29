# Kubescape plugin

Adds a `k8s-posture` stage that runs
[Kubescape](https://github.com/kubescape/kubescape) on the Kubernetes
manifests, Helm charts and Kustomize folders in the agent's work dir the way
the repo's CI runs it, and fails at the severity or compliance score CI fails
on.

```bash
har env add-plugin kubescape
```

Set `HARNESS_KUBESCAPE_FILES` (what CI scans), `HARNESS_KUBESCAPE_FRAMEWORKS`
(its frameworks) and the threshold CI fails on in `.har/harness.env`. The stage
downloads the Kubescape release `HARNESS_KUBESCAPE_VERSION` names (default
4.0.23) once and checks its SHA-256. See `.har/stages/KUBESCAPE.md` after
install.
