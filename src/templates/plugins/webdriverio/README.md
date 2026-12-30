# WebdriverIO plugin

Adds a `wdio-e2e` stage that runs the repo's own
[WebdriverIO](https://webdriver.io/) browser tests in the agent's work dir, with
the repo's wdio config, headless, against the slot's app, and fails when a test
or a hook fails.

```bash
har env add-plugin webdriverio
```

The stage runs `wdio run` with the repo's `wdio.conf.ts` or `wdio.conf.js` and
its installed WebdriverIO, with the base URL set to the slot's app. Set
`HARNESS_WDIO_CONFIG`, `HARNESS_WDIO_URL` or `HARNESS_WDIO_ARGS` in
`.har/harness.env` to match the repo's CI. See `.har/stages/WEBDRIVERIO.md`
after install.
