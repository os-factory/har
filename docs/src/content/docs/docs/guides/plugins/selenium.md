---
title: "Selenium"
description: "The repo's Selenium browser tests (Maven, Gradle, pytest or npm), run in the slot against its app the way CI runs them"
---

```bash
har env add-plugin selenium
```

This adds a `selenium-e2e` test stage that runs the repo's own
[Selenium](https://www.selenium.dev/) browser tests against the slot's app. The
tests, browsers and waits stay in the repo, so the stage fails exactly when CI's
browser tests would. Each failing test is reported with its class, name and
message, such as `tests.test_forms.TestHeavySelect2Mixin.test_selecting[Chrome]:
selenium.common.exceptions.TimeoutException`.

The stage runs `mvn -B -ntp verify` when the pom uses Selenium, `gradle test`
for a Gradle build, pytest for a Python project (through uv, poetry or `.venv`
when the repo has them), and `npm test` when `package.json` depends on
`selenium-webdriver`. `HARNESS_SELENIUM_COMMAND` replaces the command with the
one CI runs. The tests get `BASE_URL` and `API_URL` for the slot's app. Results
come from the JUnit XML reports the run writes.

Failures that happen before the app is reached are errors with their fix: a
browser that cannot start, a missing driver, a Selenium Grid that does not
answer, or a slot app that is not running. It joins the `verify` line at `full`.

`har onboard` adds the plugin to repos whose `pom.xml`, `build.gradle`,
`build.gradle.kts` or `gradle/libs.versions.toml` uses `org.seleniumhq.selenium`,
whose `requirements.txt` or `pyproject.toml` names `selenium`, or whose
`package.json` depends on `selenium-webdriver`. Reports land in
`.har/artifacts/selenium-e2e/`. See `.har/stages/SELENIUM.md` after install.
