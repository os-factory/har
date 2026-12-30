---
title: "WebdriverIO"
description: "The repo's WebdriverIO browser tests, run with its wdio config, headless, against the slot's app"
---

```bash
har env add-plugin webdriverio
```

This adds a `wdio-e2e` test stage that runs the repo's own
[WebdriverIO](https://webdriver.io/) browser tests against the slot's app. The
specs, framework, capabilities and services stay in the repo's wdio config, so
the stage fails exactly when CI's browser tests would. Each failure is reported
with its suite, test and error, such as `Sign in › opens the sign-in form:
Expect chrome's window to have title Expected: "Sign in · Acme Shop" Received: "Acme
Shop"`.

The stage runs `wdio run` with the repo's `wdio.conf.ts` or `wdio.conf.js` and
its installed WebdriverIO, headless, with `--baseUrl` set to the slot's app.
`HARNESS_WDIO_CONFIG` picks the config CI runs, `HARNESS_WDIO_URL` points the
tests at a page of the slot's app, and `HARNESS_WDIO_ARGS` adds `wdio run`
arguments such as `--suite smoke`. Results come from a reporter the stage adds
next to the repo's own.

Failures that happen before a test runs are errors with their fix: a config that
does not load, a plugin that is not installed, a browser that cannot start, or a
slot app that is not running. It joins the `verify` line at `full`.

`har onboard` adds the plugin to repos whose `package.json` depends on
`@wdio/cli` or `webdriverio`. Reports land in `.har/artifacts/wdio-e2e/`. See
`.har/stages/WEBDRIVERIO.md` after install.
