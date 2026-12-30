# WebdriverIO: authoring & adaptation guide

The `wdio-e2e` stage runs the repo's own [WebdriverIO](https://webdriver.io/)
browser tests in the agent's work dir, with the repo's wdio config and its
installed WebdriverIO, and fails when a test or a hook fails. The specs,
framework (Mocha, Jasmine or Cucumber), capabilities and services stay in the
repo, so the stage agrees with CI. Each failure is reported with its suite, test
and error, such as `Sign in › opens the sign-in form: Expect chrome's window to have
title Expected: "Sign in · Acme Shop" Received: "Acme Shop"`.

## Prerequisite

The repo's dependencies installed in the slot (`npm install`, `pnpm install` or
`yarn`), which bring `@wdio/cli` and the framework, services and reporters the
config names, and the browser the config asks for. WebdriverIO downloads the
matching driver, which needs the network the first time.

## The app under test

The stage runs `wdio run <config> --headless --baseUrl <slot URL>`, so every
`browser.url('/path')` opens the slot's app, which `har env launch` starts. The
slot URL is `http://localhost:<FE_PORT>`, or `http://localhost:<API_PORT>` when
only the API port answers (a single-process app runs there). A `BASE_URL` set in
`.har/harness.env` wins. The tests also get `BASE_URL` and `API_URL` in their
environment, for suites that read them.

| Setting | Effect |
|---|---|
| `HARNESS_WDIO_URL=/app` | Tests a page of the slot's app: the path is added to the slot URL |
| `HARNESS_WDIO_URL=http://localhost:5173` | Tests that local URL instead, for an app served on its own port |

A URL that is not on this machine is an error: the stage only tests the slot's
app.

## Running

```bash
./.har/stages/wdio-e2e.sh <agent-id>
```

| Setting | Default | Effect |
|---|---|---|
| `HARNESS_WDIO_CONFIG` | the shallowest `wdio.conf.{ts,js,mjs,cjs,mts,cts}` in the repo | The config CI runs, as a path from the repo root, such as `e2e/wdio.local.conf.ts` |
| `HARNESS_WDIO_URL` | the slot's app | See above |
| `HARNESS_WDIO_ARGS` | none | More `wdio run` arguments, such as `--suite smoke`, `--spec test/specs/login.e2e.ts` or an argument the config reads itself (`--browsers=chrome`) |

The stage runs the `wdio` binary next to the config, or in the nearest folder
above it that has one, from that folder, as `npx wdio` does. `HARNESS_WDIO_ARGS`
cannot set `--baseUrl`, `--watch` or `--debug`. The stage adds its own reporter
(`wdio-har-reporter.mjs`) next to the config's reporters, so the results come
back whatever reporters the repo uses, and the repo's reporters still write
their files.

| Result | Stage |
|---|---|
| Every test passes | pass, with the number of tests and spec files, and the browsers |
| A test fails | fail, with each failing test's suite, name and error |
| A hook fails (`before`, `beforeEach`) | fail, with the hook and its error |
| Tests failed on the browser's error page and the slot's app does not answer | error, telling the person to start the app |
| wdio fails with no failing test (the config does not load, a plugin is not installed, the browser cannot start) | error, with the cause and wdio's error lines |
| No test ran | error |
| No wdio config, or WebdriverIO not installed | error, with how to fix it |
| Tests failed but wdio exited 0 | pass, with a note listing them |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/wdio-e2e/report.json` | The config, the command, the counts, and every failing test and hook with its error |
| `.har/artifacts/wdio-e2e/workers/<cid>.json` | Each worker's spec files, browser and tests, written by the stage's reporter |
| `.har/artifacts/wdio-e2e/wdio.log` | The command and wdio's full output, with one `[har]` line per test |

The stage prints a JSON summary to stdout with `status`, `config`, `project`,
`wdio_version`, `base_url`, `command`, `exit_code`, `tests`, `passed`,
`failed`, `skipped`, `spec_files`, `browsers`, `reason`, `note`, and the first
50 failing tests. Exit code 0 means pass and 1 means fail or error
(`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **A flaky test.** Tell the person which test fails and how often. Retrying it
  (`specFileRetries`, Mocha's `retries`) or quarantining it is their decision.
  Fixing a real wait or selector problem is the agent's work.
- **A real failure.** Fix the app or the test it breaks.

## Running it like the repo's CI

When the repo already runs its WebdriverIO tests in CI, its CI decides how this
stage is set up. This takes priority over any general instruction to make the
stage pass. Copy the config, the spec selection and the arguments into
`.har/harness.env`.

| In CI | Setting |
|---|---|
| `npx wdio run ./wdio.conf.ts` | nothing |
| `npm run test:e2e` where the script is `wdio run e2e/wdio.local.conf.ts` | `HARNESS_WDIO_CONFIG=e2e/wdio.local.conf.ts` |
| `npx wdio run wdio.conf.js --suite smoke` | `HARNESS_WDIO_ARGS="--suite smoke"` |
| `npm run test:e2e -- --browsers=chrome`, an argument the config reads | `HARNESS_WDIO_ARGS="--browsers=chrome"` |
| A server started first (`npm run test:server &`) | Start it as the slot's app (the ecosystem template's script), so `har env launch` runs it |
| Tests against a deployed URL (`--baseUrl https://staging.example.com`) | Nothing: the stage tests the slot's app instead |
| A cloud grid (Sauce Labs, BrowserStack, LambdaTest) | A local config, when the repo has one, in `HARNESS_WDIO_CONFIG`: the stage runs the browser on this machine |

Report to the person, without changing it, any CI setup that looks weak, such as
a browser test job with `continue-on-error`, retries that hide failing tests, or
a suite that CI never runs.
