# plugin-ready factory line

Decides whether a bundled plugin (`src/templates/plugins/<id>/`) is ready to ship.
It installs the plugin into throwaway repos the way a user would and runs it in real
slots. It is a line, so it never joins `verificationStages`; CI runs it for every
plugin a pull request changes (`Plugin ready` job in `.github/workflows/test.yml`).

## Run it

```bash
npm run build
scripts/plugin-ready.sh <plugin-id>              # all four stations
STATION=S2 scripts/plugin-ready.sh <plugin-id>   # stations S1 to S2 only (the gate is cumulative)
scripts/plugin-ready.sh --changed origin/main    # what CI runs
```

Logs, fixture repos and per-case output land in `.har/artifacts/plugin-ready/<plugin>/`.
Plugins whose stage runs a container need Docker.

## The four stations

| Station | Stage | What must hold |
|---|---|---|
| S1 Static | `plugin-static` | Bundle files exist and scripts are executable; scripts parse and avoid bash 4 features (macOS ships bash 3.2); no em dashes in user-facing text; every `HARNESS_*` setting the plugin mentions passes the `harness.env` check that gates `har env launch`; registered in the tests (`plugins`, `onboarding`, `plugin-detect`, `verify-shell-timing`) and docs (plugins guide, stages guide, CLI reference, `STAGES.md`); `dist` built from the current source; the plugin test suites and docs drift check pass; the sample has pass, fail and tool-missing cases |
| S2 Install | `plugin-install` | `har onboard` detects and installs it (when the manifest has `detect`); `har env init` + `add-plugin` install every file with the right mode; each stage is registered and on the verify line at its tier; a second install is refused |
| S3 Behaviour | `plugin-behaviour` | Every sample case in a real slot through `har env run-stage`: exit code, status and the reason in the output |
| S4 Verify | `plugin-verify` | `har env verify` runs the stage, passes on the first pass case and fails on the first fail case (the profile's other stages are made no-ops in this fixture) |

Stations 2 to 4 each build a fresh git repo from the sample and tear their slot down.
The fixture slot is 5 (set `PLUGIN_READY_SLOT` to change it), or the profile's
highest slot when 5 is outside `agentSlots`. Slot 1 is the one most likely
held by another repo on a dev machine.

The gate runs the installed copies in `.har/stages/` (`plugin-ready.mjs`,
`plugin-*.sh`), not the files in `stages/` here. Edit both, or edit here and run
`har line add .har/lines/plugin-ready --force`; `tests/repo-lines-installed.test.ts`
fails while they differ.

## Samples

```
tests/fixtures/plugin-samples/<plugin-id>/
  fixture/      the starting repo (committed, then harnessed)
  sample.json   profile and cases
```

A case:

```json
{ "kind": "fail", "name": "failing assertion",
  "setup": "perl -pi -e 's/toBe\\(3\\)/toBe(4)/' src/math.test.js",
  "env": { "SOME_VAR": "1" },
  "cleanup": "...",
  "run": "direct",
  "expect": { "exit": 1, "status": "fail", "match": ["1 failing test"] } }
```

- `kind`: `pass`, `fail` or `tool-missing`. Each plugin needs at least one of each.
- `setup` / `cleanup`: shell run in the slot work dir. `$W` is the work dir, `$F` the fixture repo, `$SHIM` an empty folder put first on PATH for `direct` runs. The work dir is reset (`git reset --hard`, `git clean -fd`) before and after each case; undo changes to ignored files (like `node_modules`) in `cleanup`.
- `run: "direct"`: call the stage script with a bare PATH, for tool-missing cases that HAR's runner would otherwise rescue with its own PATH.
- `env` values and `expect.match` may use `${SLOT}` and the slot's env (`${API_PORT}`, `${FE_PORT}`, ...), read from its `.env.agent.<slot>`. Never hard-code one slot's ports or number.
- `expect.match`: regexes that must all match stdout plus stderr. Required, with at least one: assert the reason, not only the exit code.
- S1 rejects unknown keys and wrong types in `sample.json`, and the other stations refuse to run on such a sample.

Before opening the PR, also break the stage on purpose (for example report `pass` where it should fail) and check that S3 fails, then run the plugin once on a real project.

Plugins that shipped before this line are listed in `NO_SAMPLES_YET` in `scripts/plugin-ready.sh`; remove an id when its samples land.
