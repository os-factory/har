# Selenium: authoring & adaptation guide

The `selenium-e2e` stage runs the repo's own [Selenium](https://www.selenium.dev/)
browser tests in the agent's work dir, the way the repo's CI runs them, and
fails when a test fails. The tests, browsers and waits stay in the repo, so the
stage agrees with CI. Each failing test is reported with its class, name and
message, read from the JUnit XML reports the run writes.

- **Maven or Gradle.** JUnit or TestNG tests that use `selenium-java`.
- **pytest.** Tests that use the `selenium` package, with or without
  `pytest-selenium` or `pytest-django`.
- **npm.** Tests that use `selenium-webdriver` (mocha, Jest, Node's test runner).

## Prerequisite

The repo's build tool and its dependencies installed in the slot, and a browser.
Selenium 4.6 and later fetch the matching driver through Selenium Manager, which
needs the network the first time. A suite that drives a Selenium Grid needs the
Grid running.

## The app under test

The stage exports `BASE_URL` and `API_URL` (`http://localhost:<API_PORT>`) for
the slot's app, which `har env launch` starts. `BASE_URL` is
`http://localhost:<FE_PORT>`, or `http://localhost:<API_PORT>` when only the
API port answers (a single-process app runs there). A value set in
`.har/harness.env` wins. Many suites read their own
variable (`APP_URL`, `TEST_APP_URL`, a `-Dbase.url` property): set it in
`.har/harness.env` from the slot's port, or pass it in
`HARNESS_SELENIUM_COMMAND`. Suites that start their own server (a Django live
server, an embedded Jetty) need neither.

A slot has no display, so the suite must run its browser headless, as it does
in CI (`--headless=new` for Chrome, `-headless` for Firefox, or the suite's own
`HEADLESS` switch).

## Running

```bash
./.har/stages/selenium-e2e.sh <agent-id>
```

| Repo | Default command |
|---|---|
| `pom.xml` that uses `org.seleniumhq.selenium` | `mvn -B -ntp verify` |
| `build.gradle(.kts)` or `gradle/libs.versions.toml` that uses it | `gradle --console=plain test` |
| `pyproject.toml`, `requirements*.txt`, `setup.py`, `setup.cfg` or `Pipfile` that names `selenium` | `uv run pytest` with `uv.lock`, `poetry run pytest` with `poetry.lock`, `.venv/bin/python -m pytest` with a `.venv`, `python3 -m pytest` otherwise |
| `package.json` that depends on `selenium-webdriver` | `npm test` |

It uses the repo's `./mvnw` or `./gradlew` when there is one.
`HARNESS_SELENIUM_COMMAND` replaces the command. When the command runs pytest,
the stage adds `--junitxml` so the results come back. The stage reads every
JUnit XML report the run writes in the work dir (Maven Surefire and Failsafe,
Gradle, pytest, `mocha-junit-reporter`, `node --test --test-reporter=junit`),
so reports from earlier runs are never read.

| Result | Stage |
|---|---|
| Every test passes | pass, with the number of tests, and the most common reason for any skipped tests |
| A test fails | fail, with each failing test's class, name and message |
| Every failing test failed before reaching the app (the browser could not start, no driver, a Grid that does not answer) | error, with the cause and its fix |
| Tests failed on the browser's error page and the slot's app does not answer at `BASE_URL` | error, telling the person to start the app |
| The command fails with no failing test in a report (a compile error, missing dependencies) | error, with the build's error lines |
| No test ran | error |
| Tests failed but the command passed (failures ignored) | pass, with a note listing them |
| The run writes no JUnit XML | pass or fail from the exit code, with a note |

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/selenium-e2e/report.json` | The command, the reports read, and every test with its outcome and message |
| `.har/artifacts/selenium-e2e/selenium.log` | The command and its full output |

The stage prints a JSON summary to stdout with `status`, `mode` (`maven`,
`gradle`, `pytest` or `npm`), `command` and where it came from
(`command_from`), `base_url`, `reports`, `tests`, `passed`, `failed`,
`skipped`, `reason`, `note`, and the first 50 failing tests. Exit code 0 means
pass and 1 means fail or error (`status: "error"` and an `error` message in the
JSON).

## Tuning what fails

- **A flaky test.** Tell the person which test fails and how often. Retrying or
  quarantining it is their decision. Fixing a real wait or locator problem is
  the agent's work.
- **A real failure.** Fix the app or the test it breaks.

## Running it like the repo's CI

When the repo already runs its Selenium tests in CI, its CI decides how this
stage is set up. This takes priority over any general instruction to make the
stage pass. Copy the command, the test selection and the variables the tests
read into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `mvn verify -pl e2e -Pselenium` | `HARNESS_SELENIUM_COMMAND="mvn -B -ntp verify -pl e2e -Pselenium"` |
| A build step, then `mvn verify -pl browser-tests -Dwicket.selenium=true` | `HARNESS_SELENIUM_COMMAND="mvn -B -ntp -q install -DskipTests && mvn -B -ntp verify -pl browser-tests -Dwicket.selenium=true"` |
| `./gradlew e2eTest` | `HARNESS_SELENIUM_COMMAND="./gradlew --console=plain e2eTest"` |
| `uv run pytest -m selenium` | `HARNESS_SELENIUM_COMMAND="uv run pytest -m selenium"` |
| `pytest e2e --driver Chrome` with `TEST_APP_URL` | `HARNESS_SELENIUM_COMMAND="pytest e2e --driver Chrome"` and `TEST_APP_URL` set from the slot's port |
| `npm run test:e2e` | `HARNESS_SELENIUM_COMMAND="npm run test:e2e"` |

Report to the person, without changing it, any CI setup that looks weak, such as
a browser test job with `continue-on-error`, `maven.test.failure.ignore`, retries
that hide failing tests, or a suite that CI never runs.
