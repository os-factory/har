# selenium plugin sample

A small shop app for the selenium plugin-ready samples. `server.js` serves the
pages in `public/` on the slot's port, and `tests/shop.test.js` drives them in
headless Chrome with `selenium-webdriver` on Node's test runner, which writes
JUnit XML to `test-results/junit.xml`. `extra/pom.xml` is a Maven project that
uses Selenium, for the Maven cases.
