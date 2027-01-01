# e2e plugin

Adds an `e2e-tests` stage that runs the repo's own [e2e](https://e2e.com) tests
in the agent's work dir, with the repo's `e2e.config.ts`, in strict-cache mode
against the slot's app, and fails when a test fails.

```bash
har env add-plugin e2e
```

The stage runs `e2e run --strict-cache` with the repo's config and its installed
e2e, with `APP_URL` set to the slot's app. Agent steps replay the recordings
committed in `.e2e/cache/`, and by default the run calls no model. Set
`HARNESS_E2E_CONFIG`, `HARNESS_E2E_URL`, `HARNESS_E2E_ARGS` or
`HARNESS_E2E_MODEL` in `.har/harness.env` to match the repo's CI. See
`.har/stages/E2E.md` after install.
