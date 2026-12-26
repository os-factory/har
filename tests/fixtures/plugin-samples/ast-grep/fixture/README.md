# ast-grep fixture

sgconfig.yml loads two rules: no-console-log at error severity and no-var at
warning severity, each with a test in rule-tests/. src/app.js uses var, so the
scan reports one warning and passes.
