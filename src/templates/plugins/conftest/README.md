# Conftest plugin

Adds a `policy-check` stage that runs [Conftest](https://github.com/open-policy-agent/conftest)
on the agent's work dir with the repo's own Rego policies, the way the repo's CI
runs it. Policy failures fail the stage, warnings are reported, and
`--fail-on-warn` fails on warnings too.

```bash
har env add-plugin conftest
```

Set `HARNESS_CONFTEST_FILES` (the files CI checks) and `HARNESS_CONFTEST_ARGS`
(its options) in `.har/harness.env`. The stage downloads the Conftest release
`HARNESS_CONFTEST_VERSION` names (default 0.71.1) once and checks its SHA-256.
See `.har/stages/CONFTEST.md` after install.
