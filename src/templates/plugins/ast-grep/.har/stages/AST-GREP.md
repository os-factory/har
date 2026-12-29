# ast-grep scan: authoring & adaptation guide

The `ast-grep-scan` stage runs [ast-grep](https://ast-grep.github.io) with the
repo's own rules on the agent's work dir, and fails when ast-grep would fail
the repo's CI. A repo writes its rules as code patterns in YAML (a banned
call, a deprecated API, a JSDoc tag its style forbids) and lists their
folders in `sgconfig.yml`. ast-grep matches the patterns against the syntax
tree, so formatting and comments don't hide a match.

## Prerequisite

The stage needs the ast-grep version `HARNESS_AST_GREP_VERSION` names
(default 0.51.4). It looks for it in this order.

- **`HARNESS_AST_GREP_BIN`**, or **`ast-grep` on PATH**, used only when it
  reports that version. The stage logs why it skips one at another version.
- **The npm download.** ast-grep's GitHub releases list no checksums, and its
  npm packages carry the same binaries. The stage downloads this machine's
  package (`@ast-grep/cli-<platform>`) from the npm registry once into
  `~/.cache/har/ast-grep/<version>` (under `$XDG_CACHE_HOME` when that is
  set), and checks it against the SHA-512 the registry publishes for it.
  Delete the folder to download again.

## Running

```bash
./.har/stages/ast-grep-scan.sh <agent-id>
```

The stage runs `ast-grep scan` from the work dir with the options and paths
in `HARNESS_AST_GREP_ARGS`. ast-grep reads `sgconfig.yml` (rule, utility and
test folders) and skips the files `.gitignore` names. With
`HARNESS_AST_GREP_TEST=1` the stage first runs `ast-grep test`, which checks
each rule against its `valid` and `invalid` cases and saved snapshots.

| Result | Stage |
|---|---|
| No match at error severity | pass, with warnings and hints listed |
| A match at error severity | fail |
| A rule test that fails (`HARNESS_AST_GREP_TEST=1`) | fail, naming the rule |
| No `sgconfig.yml`, or a config or rule ast-grep can't load | error |

Each rule's `severity` in its YAML decides whether a match fails the stage.

## Artifacts

Written to the slot's work dir, so each slot keeps its own.

| Path | Content |
|---|---|
| `.har/artifacts/ast-grep-scan/report.json` | The rule-test counts and every match |
| `.har/artifacts/ast-grep-scan/ast-grep.log` | Each command, its exit code and ast-grep's output |

The stage prints a JSON summary to stdout with `status`, the `version` and
where it came from (`version_from`), the `binary` used, `tests` (passed,
failed and the failing rules), `findings_count`, `findings_by_severity`,
`reason`, and up to 50 matches, errors first, with rule, severity, message,
note, file, line and column. Exit code 0 means pass and 1 means fail or error
(`status: "error"` and an `error` message in the JSON).

## Tuning what fails

- **A rule's weight.** Its `severity` in the rule file, or `--error`,
  `--warning`, `--info`, `--hint` and `--off` with rule ids in
  `HARNESS_AST_GREP_ARGS`.
- **Which rules run.** `--filter <regex>` on rule ids.
- **Which files.** Paths in `HARNESS_AST_GREP_ARGS`, `--globs`, the rule's own
  `files` and `ignores`, and `.gitignore`.
- **One match.** An `// ast-grep-ignore: <rule-id>` comment on the line above
  it (in the language's comment syntax).
- **An intended exception.** Tell the person which rule matches and why the
  code needs it. Adding an ignore comment or changing a rule is their
  decision.

## Running it like the repo's CI

When the repo already runs ast-grep (a workflow step, `ast-grep/action`, an
npm script CI calls, a pre-commit hook), its CI decides how this stage is set
up. This takes priority over any general instruction to make the stage pass.
Copy the CI setup into `.har/harness.env`.

| In CI | Setting |
|---|---|
| `ast-grep scan` options and paths (`--config`, `--filter`, `--error=<rule>`, `--globs`, `src/`), or the action's `config:` and `paths:` | `HARNESS_AST_GREP_ARGS="--config tools/sgconfig.yml src"` |
| `ast-grep test` before the scan | `HARNESS_AST_GREP_TEST=1` |
| A pinned version (`@ast-grep/cli@x`, `ast-grep-cli==x`, the action's `version:`, a release download) | `HARNESS_AST_GREP_VERSION=0.36.2` |

`--json`, `--format`, `--report-style`, `--interactive`, `--update-all` and
`--stdin` are refused in `HARNESS_AST_GREP_ARGS`, as is the `scan` subcommand
itself: the stage sets the output and never rewrites files. Paths must be
inside the repo. `HARNESS_AST_GREP_TEST=1` runs `ast-grep test` with the
`--config` given in `HARNESS_AST_GREP_ARGS`.

When CI uses an unpinned version (`npx @ast-grep/cli`, the action's default),
the stage runs its own default, so pin the version CI last used when results
must match. Rules that use `fix` are reported as matches. The stage never
applies the fix.

Report to the person, without changing it, any CI setup that looks weak, such
as rules set to `--off` that the code breaks, or a step that never fails the
job (`|| true`). When the repo has an `sgconfig.yml` but doesn't run ast-grep
in CI, start with the defaults.
