# Selenium plugin

Adds a `selenium-e2e` stage that runs the repo's own
[Selenium](https://www.selenium.dev/) browser tests in the agent's work dir,
against the slot's app, the way the repo's CI runs them, and fails when a test
fails.

```bash
har env add-plugin selenium
```

The stage runs `mvn -B -ntp verify`, `gradle test`, pytest or `npm test`,
depending on where the repo uses Selenium, with `BASE_URL` and `API_URL` set
for the slot's app. Set `HARNESS_SELENIUM_COMMAND` in `.har/harness.env` to the
command CI runs. See `.har/stages/SELENIUM.md` after install.
