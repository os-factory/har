---
title: "e2e"
description: "The repo's e2e tests, run with its e2e config in strict-cache mode, replaying the committed recordings against the slot's app"
---

```bash
har env add-plugin e2e
```

This adds an `e2e-tests` test stage that runs the repo's own
[e2e](https://e2e.com) tests against the slot's app. The tests, targets and
engines stay in the repo's `e2e.config.ts`, and the recordings of its agent
steps stay in `.e2e/cache/`, so the stage fails exactly when CI's e2e tests
would. Each failure is reported with its test and error, such as `greets the
name you type: ASSERTION_FAILED: expect.toHaveText failed locator:
getByRole("status") expected: text "hello, Ada!" observed: text "hi, Ada!"`.

The stage runs `e2e run --strict-cache` with the repo's config and its installed
e2e, with `APP_URL` set to the slot's app when it answers. An `agent.act` step
replays its recording, and one whose recording no longer matches the app fails.
By default the run calls no model: the model keys stay out of the run, and a
test with a step that has no committed recording fails with how to record it.
`HARNESS_E2E_MODEL=on` lets those steps call the model the config names.

`HARNESS_E2E_CONFIG` picks the config CI runs, `HARNESS_E2E_URL` points the
tests at a page of the slot's app, and `HARNESS_E2E_ARGS` adds `e2e run`
arguments such as `--target web` or `--tag deterministic`. Failures that happen
before a test runs are errors with their fix: a config that does not load, e2e
not installed, or a slot app that is not running. It joins the `verify` line at
`full`.

`har onboard` adds the plugin to repos with an `e2e.config.ts` at the root or in
`tests/`, `e2e/` or `tests/e2e/`, or whose `package.json` depends on `e2e`. Reports land in `.har/artifacts/e2e-tests/`.
See `.har/stages/E2E.md` after install.
