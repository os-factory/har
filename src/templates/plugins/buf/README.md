# buf plugin

Adds a `proto-check` stage that runs [buf](https://github.com/bufbuild/buf)
`lint`, `format` and `breaking` on the agent's work dir the way the repo's CI
runs them. `buf breaking` compares the slot's protobuf files with the point
where its branch left the base branch, so a change that would break existing
clients fails the stage.

```bash
har env add-plugin buf
```

Set `HARNESS_BUF_INPUT` (the folder CI passes to buf) and `HARNESS_BUF_CHECKS`
(the checks CI runs) in `.har/harness.env`. The stage downloads the buf release
`HARNESS_BUF_VERSION` names (default 1.76.0) once and checks its SHA-256. See
`.har/stages/BUF.md` after install.
