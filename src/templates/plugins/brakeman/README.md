# Brakeman plugin

Installs a `rails-sast` stage that runs [Brakeman](https://brakemanscanner.org)
on the Rails app in the agent work dir, so Rails security mistakes (SQL
injection, cross-site scripting, command injection, unsafe redirects, mass
assignment) fail verification before they reach the default branch.

```bash
har env add-plugin brakeman
```

What it adds:

- `.har/stages/rails-sast.sh`, the stage script (registered in `.har/stages.json`
  and added to the `verify` line at `full`, or to `verificationStages` in a harness that still has it)
- `.har/stages/BRAKEMAN.md`, the adaptation guide

It uses the repo's own `bin/brakeman` (after `bundle install`) or a `brakeman` on
PATH, at the version the app's `Gemfile.lock` pins, or a running Docker daemon
(the stage then installs that Brakeman once into `~/.cache/har/brakeman` and runs
it in the official `ruby` image). No Gemfile changes.

Run it:

```bash
./.har/stages/rails-sast.sh 1
```

Findings land in `.har/artifacts/rails-sast/report.json`. Brakeman's own exit
code decides pass or fail, so the app's `config/brakeman.yml`,
`config/brakeman.ignore` and the CI's options count as they do in CI. When the
repo already runs Brakeman in CI, copy its app folders, options and version with
the `HARNESS_BRAKEMAN_*` settings. A file Brakeman can't parse fails the stage.
See `.har/stages/BRAKEMAN.md` for accepting reviewed warnings and for copying
the CI setup.
