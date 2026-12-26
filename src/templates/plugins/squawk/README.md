# Squawk plugin

Adds a `migration-lint` stage that runs
[Squawk](https://github.com/sbdchd/squawk) on the Postgres migrations the
agent's work dir adds or changes against the base branch, with the repo's
`.squawk.toml`, the way the repo's CI runs it, and fails on any finding.

```bash
har env add-plugin squawk
```

Set `HARNESS_SQUAWK_FILES` (the migration files CI lints, such as
`migrations/*.sql`) and `HARNESS_SQUAWK_ARGS` (its options) in
`.har/harness.env`. The stage downloads the Squawk version
`HARNESS_SQUAWK_VERSION` names (default 2.77.0) once from the npm registry and
checks its SHA-512. See `.har/stages/SQUAWK.md` after install.
