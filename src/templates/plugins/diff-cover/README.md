# diff-cover plugin

Adds a `diff-coverage` stage that runs the repo's tests with coverage in the
agent's work dir and measures, with
[diff-cover](https://github.com/Bachmann1234/diff_cover), how much of the code
the change adds or edits is covered. It fails when that share is below the
patch target in the repo's `codecov.yml`, the check Codecov runs on a pull
request.

```bash
har env add-plugin diff-cover
```

Install diff-cover with `pipx install diff-cover`. Set
`HARNESS_DIFF_COVER_COMMAND` in `.har/harness.env` to the test command CI runs
before it uploads coverage, and `HARNESS_DIFF_COVER_TARGET` when the repo has
no Codecov patch target. See `.har/stages/DIFF-COVER.md` after install.
