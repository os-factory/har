# oasdiff plugin

Adds an `openapi-check` stage that runs
[oasdiff](https://github.com/oasdiff/oasdiff) `breaking` on the agent's work
dir the way the repo's CI runs it. It compares the slot's OpenAPI spec with the
same spec at the point where its branch left the base branch, so a change that
would break existing API clients fails the stage.

```bash
har env add-plugin oasdiff
```

Set `HARNESS_OASDIFF_SPEC` (the spec CI passes as the revision) in
`.har/harness.env`, and `HARNESS_OASDIFF_FAIL_ON` when CI fails on `WARN` and no
`.oasdiff.yaml` says so. The stage downloads the oasdiff release
`HARNESS_OASDIFF_VERSION` names (default 1.46.0) once and checks its SHA-256.
See `.har/stages/OASDIFF.md` after install.
