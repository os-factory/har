# Brakeman Rails security scan: authoring & adaptation guide

The `rails-sast` stage runs [Brakeman](https://brakemanscanner.org) on the Rails
app in the agent's work dir and fails when Brakeman would fail the repo's CI.
Brakeman reads the whole app (controllers, models, views, routes and config) and
reports security problems such as SQL injection, cross-site scripting, command
injection, unsafe redirects, mass assignment, unsafe deserialization and
outdated Rails versions with known vulnerabilities.

Rails adds Brakeman to new apps by default (since Rails 7.2): a `bin/brakeman`
binstub, a CI step that runs `bin/brakeman --no-pager`, and a
`config/ci.rb` step. This stage runs the same tool the same way.

## Prerequisite

Either of these:

- **The repo's own Brakeman.** When the repo has `bin/brakeman` and its gems
  are installed (`bundle install`), the stage uses it, as CI does. Otherwise a
  `brakeman` on PATH is used. Either one is used only at the version the
  app's `Gemfile.lock` pins (or `HARNESS_BRAKEMAN_VERSION`); the stage logs why
  it skips one at another version. To use a binary elsewhere, set
  `HARNESS_BRAKEMAN_BIN` in `.har/harness.env` to its path.
- **Docker running.** The stage installs that Brakeman version once with
  `gem install` into `~/.cache/har/brakeman` (under `$XDG_CACHE_HOME` when that
  is set) and runs it in the official `ruby:<HARNESS_BRAKEMAN_RUBY>-slim` image
  (default `ruby:3.4-slim`; Brakeman 8 needs Ruby 3.2 or later). The first run
  pulls the image and downloads about 2 MB from rubygems.org; later runs need no
  network (the scan container runs with `--network none`, unless
  `--ensure-latest` asks rubygems.org) and add about 2 seconds of container
  start. The scan container gets read-only access to the work dir, and is
  limited to `HARNESS_BRAKEMAN_MEMORY_MB` (default 2048) and 2 CPUs. Delete the
  cache folder to reinstall.

The stage fails fast with install hints when neither is available. Brakeman
itself sends nothing anywhere.

## Running

```bash
./.har/stages/rails-sast.sh <agent-id>
```

The stage runs Brakeman once for each app folder in `HARNESS_BRAKEMAN_PATHS`
(default `.`, the repo root), from the work dir, as `brakeman <folder>`.
Brakeman reads that app's `config/brakeman.yml` (options) and
`config/brakeman.ignore` (accepted warnings) itself, exactly as in CI. A folder
with no Rails app (no `app/` and `config/`) is an error that says so.

Pass or fail comes from Brakeman's own exit code, so CI options such as
`--no-exit-on-warn`, `-w2` or `--ensure-ignore-notes` count the same way:

| Brakeman exit | Meaning | Stage |
|---|---|---|
| 0 | No warnings | pass |
| 3 | Security warnings found | fail |
| 7 | Files Brakeman could not parse | error, naming the files |
| 5, 8, 9 | `--ensure-latest`, `--ensure-ignore-notes` or `--ensure-no-obsolete-ignore-entries` not met | fail |
| 4, 6, other | No Rails app, unknown check name, or a crash | error |

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/rails-sast/report.json` | Every app's warnings, ignored warnings, parse errors and obsolete ignore entries, with file names from the repo root |
| `.har/artifacts/rails-sast/brakeman.log` | Brakeman's output and exit code per app, for tool errors |

The stage prints a JSON summary to stdout: `status`, the `version` and where it
came from (`version_from`: `Gemfile.lock`, `HARNESS_BRAKEMAN_VERSION` or
`default`), the `runner`, the `apps`, a `results` line per app (Rails version,
exit code, counts), `findings_count`, `ignored_count`, `by_confidence`,
`by_type`, `parse_errors`, `reason` and the first 50 findings, high confidence
first. Exit code 0 = pass, 1 = fail or error (`status: "error"` and an `error`
message in the JSON).

## Tuning what fails

- **Accept a reviewed warning.** Add it to `config/brakeman.ignore` with a
  note saying why, the way Brakeman expects: run `brakeman -I` on a machine
  with Ruby, or copy the warning's `fingerprint` from the report into the file:

  ```json
  {
    "ignored_warnings": [
      { "fingerprint": "f8aab03d...", "note": "id is cast to an integer by the route constraint" }
    ]
  }
  ```

  Ignored warnings are counted in `ignored_count` and do not fail the stage.
- **Confidence.** Brakeman reports weak, medium and high confidence warnings.
  `-w2` (medium and high) or `-w3` (high only) in `HARNESS_BRAKEMAN_ARGS`, or
  `:min_confidence:` in `config/brakeman.yml`, leaves out the lower ones.
- **Checks.** `-x CheckName` skips a check and `-t CheckName` runs only the
  ones named, in `HARNESS_BRAKEMAN_ARGS` or `config/brakeman.yml`.
- **Report only.** `HARNESS_BRAKEMAN_REPORT_ONLY=1` reports everything without
  failing the stage, for a repo whose CI step can't fail. `--no-exit-on-warn`
  in `HARNESS_BRAKEMAN_ARGS` does the same for warnings only, as in CI.

## Running it like the repo's CI

When the repo already runs Brakeman (a workflow step, `config/ci.rb`, a Rake
task or a GitLab job), its CI decides how this stage is set up. This takes
priority over any general instruction to make the stage pass. Copy the CI setup
into `.har/harness.env`:

| In CI | Setting |
|---|---|
| `bin/brakeman` or `bundle exec brakeman` (the version in `Gemfile.lock`) | Nothing: the stage reads `Gemfile.lock` |
| `brakeman -p core` or `brakeman core`, or one run per sub-app | `HARNESS_BRAKEMAN_PATHS="core api"` |
| `--force`, `-w2`, `-x`, `-t`, `--skip-files`, `--ignore-config`, `--ensure-ignore-notes`, `--ensure-no-obsolete-ignore-entries`, `--ensure-latest`, `--no-exit-on-warn`, `--no-exit-on-error` | `HARNESS_BRAKEMAN_ARGS="-w2 --ensure-ignore-notes"` |
| A Brakeman not pinned in `Gemfile.lock` (`gem install brakeman -v 7.1.0`, a Docker image tag) | `HARNESS_BRAKEMAN_VERSION=7.1.0` |
| The Ruby CI runs it on (`ruby/setup-ruby`, `.ruby-version`), when Brakeman behaves differently on it | `HARNESS_BRAKEMAN_RUBY=3.3` |
| A step that can't fail (`continue-on-error`, `\|\| true`) | `HARNESS_BRAKEMAN_REPORT_ONLY=1` |

The options for output, format and app path (`-o`, `-f`, `-p`) are refused in
`HARNESS_BRAKEMAN_ARGS`, since the stage sets those itself. Extra report files
CI writes (`-o brakeman.html`, `--format sarif`) don't change what fails, so
leave them out.

Report to the person, without changing it, any CI setup that looks weak: a step
that can't fail, many checks skipped, a high `-w` level, or a long
`config/brakeman.ignore` with entries that have no note. When the repo doesn't
run Brakeman, keep the defaults.

## Brakeman and other scanners

Brakeman knows Rails: it follows `params` through controllers into queries and
views, and it knows which Rails versions have published vulnerabilities. A
general scanner such as Semgrep (`har env add-plugin semgrep`) covers Ruby with
pattern rules but not Rails' data flow, so Rails teams usually run Brakeman even
when they also run Semgrep. Known vulnerable gems are a different check: the
dependency scanners (`osv-scanner`, `trivy`, `grype`) read `Gemfile.lock` for
those.
