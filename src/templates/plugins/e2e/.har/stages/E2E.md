# e2e: authoring & adaptation guide

The `e2e-tests` stage runs the repo's own [e2e](https://e2e.com) tests in the
agent's work dir, with the repo's `e2e.config.ts` and its installed e2e, in
strict-cache mode, and fails when a test fails. The tests, targets, engines and
the committed recordings in `.e2e/cache/` stay in the repo, so the stage agrees
with CI. Each failure is reported with its test and error, such as `greets the
name you type: ASSERTION_FAILED: expect.toHaveText failed locator:
getByRole("status") expected: text "hello, Ada!" observed: text "hi, Ada!"`.

## Prerequisite

The repo's dependencies installed in the slot (`npm install`, `pnpm install` or
`yarn`), which bring `e2e` and the engines the config names (`@e2e-dev/web` for
a browser). The web engine downloads its browser the first time, which needs the
network.

## The app under test

When the slot's app answers, the stage sets `APP_URL`, `E2E_BASE_URL`,
`E2E_APP_URL` and `BASE_URL` to it for the run. `e2e init` writes a config that
reads `APP_URL`, so the tests open the slot's app, which `har env launch`
starts. The slot URL is `http://localhost:<FE_PORT>`, or
`http://localhost:<API_PORT>` when only the API port answers. A `BASE_URL` set
in `.har/harness.env` wins.

When the slot's app does not answer, the stage leaves those variables unset, so
a config that starts its own app (`app.command`, a `server()` service) starts it
as in CI, and the stage adds a note.

| Setting | Effect |
|---|---|
| `HARNESS_E2E_URL=/app` | Tests a page of the slot's app: the path is added to the slot URL |
| `HARNESS_E2E_URL=http://localhost:5173` | Tests that local URL instead, for an app served on its own port |

A `HARNESS_E2E_URL` that is not on this machine, or where nothing answers, is an
error.

## Model calls

The stage runs `e2e run --strict-cache`, so an `agent.act` step whose recording
no longer replays fails with `REPLAY_STALE`, and the run never writes the cache.

| Setting | Effect |
|---|---|
| `HARNESS_E2E_MODEL=off` (default) | The run calls no model. The keys e2e's model providers read (`AI_GATEWAY_API_KEY`, `VERCEL_OIDC_TOKEN`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY`, `OPENCODE_API_KEY`, `E2E_OAUTH_CREDENTIALS`) stay out of the run. A test with a step that has no committed recording fails, and so does a run that reports model tokens (a stored subscription login) |
| `HARNESS_E2E_MODEL=on` | Steps with no recording, `agent.assert`, `agent.waitFor` and `agent.extract` call the model the config names, with the keys in the environment |

A step with no recording needs a model once: run the test locally without
`--strict-cache`, then commit its recording in `.e2e/cache/`. Whether to record
it, or to turn the model on, is the person's decision.

## Running

```bash
./.har/stages/e2e-tests.sh <agent-id>
```

| Setting | Default | Effect |
|---|---|---|
| `HARNESS_E2E_CONFIG` | the shallowest `e2e.config.{ts,mts,js,mjs}` in the repo | The config CI runs, as a path from the repo root, such as `tests/e2e.config.ts` |
| `HARNESS_E2E_URL` | the slot's app | See above |
| `HARNESS_E2E_ARGS` | none | More `e2e run` arguments, such as `--target web`, `--tag deterministic`, `--grep checkout` or test files |
| `HARNESS_E2E_MODEL` | `off` | See above |

The stage runs the `e2e` binary next to the config, or in the nearest folder
above it that has one, from the config's folder with `--config`, with `CI=1`,
and with e2e's update check and telemetry off. `HARNESS_E2E_ARGS` cannot set
`--config`, `--reporter`, `--no-cache`, `--watch`, `--step` or
`--update-snapshots`. The stage reads e2e's JSON report (`--reporter
json,list`), so the config's `list`, `dot`, `line`, `junit`, `markdown` and
`ctrf` reporters are replaced for the run, and its other reporters still run.
e2e writes its own output (`.e2e/results/`) where the config says.

| Result | Stage |
|---|---|
| Every test passes with no model call | pass, with the number of tests, files and targets |
| A test fails | fail, with each failing test's name and error |
| A step has no committed recording, with the model off | fail, naming the test, with how to record it |
| Every test failed because the app does not answer (`APP_UNREACHABLE`) | error, telling the person to start the app |
| The config starts its own app where one already answers (`APP_ALREADY_RUNNING`), such as the slot's app on a port its dev script fixes | error, with the `HARNESS_E2E_URL` to set |
| e2e could not run the suite (the config does not load, a test file does not compile, the agent has no model) | error, with e2e's error |
| No test ran | error |
| No e2e config, or e2e not installed | error, with how to fix it |
| A test passed only on a retry | pass, with a note |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/e2e-tests/report.json` | The config, the command, the counts, every failing test with its error, and the tests with a step that has no recording |
| `.har/artifacts/e2e-tests/e2e-report.json` | e2e's own report (`report-1`), with every test, attempt and step |
| `.har/artifacts/e2e-tests/e2e.log` | The command and e2e's list output |

The stage prints a JSON summary to stdout with `status`, `config`,
`e2e_version`, `model`, `app_url`, `command`, `exit_code`, `tests`, `passed`,
`failed`, `flaky`, `skipped`, `files`, `targets`, `model_tokens`, `reason`,
`note`, `unrecorded`, and the first 50 failing tests. Exit code 0 means pass and
1 means fail or error (`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **A flaky test.** Tell the person which test fails and how often. Retrying it
  (`retries`) or quarantining it is their decision. Fixing a real wait or
  locator problem is the agent's work.
- **A stale recording.** The app changed under an `agent.act` step. Check the
  change is intended, then record the step again and commit it.
- **A real failure.** Fix the app or the test it breaks.

## Running it like the repo's CI

When the repo already runs its e2e tests in CI, its CI decides how this stage is
set up. This takes priority over any general instruction to make the stage
pass. Copy the config, the test selection and the arguments into
`.har/harness.env`.

| In CI | Setting |
|---|---|
| `npx e2e run` or `npx e2e run --strict-cache` | nothing |
| `npx e2e run` in `working-directory: tests` | nothing when `tests/e2e.config.ts` is the only config, else `HARNESS_E2E_CONFIG=tests/e2e.config.ts` |
| `npx e2e run --config e2e.mock.config.ts` | `HARNESS_E2E_CONFIG=e2e.mock.config.ts` |
| `npx e2e run --target web --tag deterministic` | `HARNESS_E2E_ARGS="--target web --tag deterministic"` |
| An agent step with a model key (`AI_GATEWAY_API_KEY` from a secret) | Tell the person: the stage calls no model unless they set `HARNESS_E2E_MODEL=on` |
| The config starts the app with `app.command` on a fixed port, and the slot's app runs on that port too | `HARNESS_E2E_URL=http://localhost:<port>` |
| Tests against a deployed URL (`APP_URL` set to a preview) | Nothing: the stage tests the slot's app instead |
| A device or desktop target (iOS, Android, Electron, macOS) | `HARNESS_E2E_ARGS="--target <name>"` when this machine has the simulator, emulator or app, else a web target |

Report to the person, without changing it, any CI setup that looks weak, such as
an e2e job with `continue-on-error`, retries that hide failing tests, or a suite
that CI never runs.
