# Knip unused code check, authoring and adaptation guide

The `unused-code` stage runs [Knip](https://knip.dev) on the JavaScript or
TypeScript project in the agent's work dir and fails when Knip reports an
issue. Knip follows the imports from the project's entry files and reports
what nothing uses and what is missing:

- unused files, exports, types, enum and namespace members, and duplicate exports;
- unused `dependencies` and `devDependencies`;
- unlisted dependencies (imported, missing from `package.json`), unlisted
  binaries (used in scripts) and unresolved imports;
- with `--include cycles` (Knip 6), circular imports.

Knip has plugins for the tools a project uses (Vite, Vitest, Jest, ESLint,
Next.js, Storybook and many more). Each plugin reads that tool's config to
find more entry files and the dependencies the config uses.

## Prerequisite

- **Installed dependencies.** Knip reads `node_modules` and loads the tools'
  config files (`vite.config.ts`, `vitest.config.ts`, a `tsconfig.json` that
  extends a package). Without them it reports test files, setup files and
  binaries as unused, or stops on a config it can't load. `har env launch`
  installs the dependencies with the repo's package manager. When the
  project's `package.json` lists dependencies and there is no `node_modules`
  in the Knip folder or the repo root, the stage fails with that reason and
  runs nothing.
- **Knip.** The stage runs the repo's own Knip (`node_modules/.bin/knip` in
  the Knip folder, else in the repo root), the version the lockfile pins and
  CI runs. When `package.json` lists `knip` and it is missing from
  `node_modules`, the stage fails and asks for a new launch. A repo with no
  Knip of its own gets `knip@HARNESS_KNIP_VERSION` (default 6.57.0) installed
  once with npm into `~/.cache/har/knip/<version>` (under `$XDG_CACHE_HOME`
  when set). That leaves the repo's `package.json` and lockfile untouched.
  Knip run from the cache still reads the repo's config file, `tsconfig.json`
  and the tool configs, and loads them with the repo's own packages.
- **Node.js.** Knip 6 needs Node `^20.19.0 || >=22.12.0`, Knip 5 needs
  `>=18.18.0`. The stage uses the Node HAR picked at launch.

Knip sends nothing anywhere. Installing it into the cache downloads it from
the npm registry once.

## Running

```bash
./.har/stages/unused-code.sh <agent-id>
```

The stage runs Knip in `HARNESS_KNIP_DIR` (default the repo root) with the
options in `HARNESS_KNIP_ARGS`, and reads its JSON report and exit code:

| Knip | Stage |
|---|---|
| Exit 0 | Pass. When the report still lists issues (`--max-issues`), the summary says how many in `note` |
| Exit 1 with issues | Fail, `outcome: "failed"` |
| Exit 1 with no issues | Fail on the configuration or tag hints treated as errors, listed in `hints` |
| Exit 2, or no JSON report | Error, with Knip's own message (a config it can't load, an unknown issue type, a config file that doesn't exist, an unknown option) |

HAR's own files under `.har/` (such as the PM2 template `.har/ecosystem.agent.template.cjs`) are absent from the checkout CI runs Knip on, so the stage leaves them out of the counts. A run where Knip flagged only those files passes and names them in `note`.

## Artifacts

Written to the **main repo root**, under `.har/artifacts/unused-code/`:

| Path | Content |
|---|---|
| `report.json` | Knip's JSON report (Knip 6 lists the issues per file, Knip 5 lists unused files apart) |
| `knip.log` | Knip's text report with the configuration hints (Knip 6), its errors, and the npm log of a cache install |

The stage prints a JSON summary to stdout with `status`, `outcome` (`passed`,
`failed` or `error`), the Knip version and where it came from
(`knip_source`: `repo` or `cache`), the Node version, the folder, the Knip
options, the config file Knip reads, `issues_count`, `counts` per issue type,
`suppressed` (Knip 6 suppressions) and the first 50 issues with their type,
file, symbol and line. Exit code 0 means pass. Exit code 1 means Knip found
issues, or an error such as a refused setting, dependencies that are not
installed or a config Knip can't load (`outcome: "error"` and an `error`
message).

## Tuning what fails

- **Knip's config file.** Knip reads `knip.json`, `knip.jsonc`, `.knip.json`,
  `.knip.jsonc`, `knip.ts`, `knip.js`, `knip.config.ts`, `knip.config.js` or
  the `knip` key in `package.json`, in the Knip folder. Entry files,
  `project` files, `ignore`, `ignoreDependencies`, `ignoreBinaries`,
  `ignoreExportsUsedInFile`, per-type `rules` and workspaces all live there.
  The stage reads the same file CI reads.
- **One export.** A JSDoc tag such as `/** @public */` keeps an export out of
  the report. A team tag works with `--tags=-knipignore` in the options.
- **Issue types.** `--include files,dependencies` checks only those types and
  `--exclude types,enumMembers` checks all but those, as options.
- **Report only.** `HARNESS_KNIP_REPORT_ONLY=1` reports issues without failing
  the stage, for a repo whose CI step can't fail. Errors still fail it.

## Running it like the repo's CI

When the repo already runs Knip (a workflow step such as `pnpm knip`,
`npm run lint:knip` or `npx knip`, usually calling a `package.json` script),
its CI decides how this stage is set up. This takes priority over any
general instruction to make the stage pass. Find the script the step runs
and copy the Knip options in that script and in the step into
`.har/harness.env`:

| In CI | Setting |
|---|---|
| The options after `knip` in the script or step (`--production`, `--strict`, `--include files,dependencies`, `--exclude types`, `--dependencies`, `--exports`, `--files`, `--workspace packages/web`, `--tags=-knipignore`, `--config knip.ci.json`, `--include-entry-exports`, `--treat-config-hints-as-errors`, `--max-issues 10`, `--cache`, `--no-gitignore`) | `HARNESS_KNIP_ARGS="--production --include files,dependencies"` |
| Several Knip runs (`knip && knip --production`) | Copy the stricter run and report the other one, since the stage runs Knip once |
| `working-directory: web`, or `cd web &&` before Knip | `HARNESS_KNIP_DIR=web` (the stage runs the Knip installed in that folder, else in the repo root) |
| `--directory web` | `HARNESS_KNIP_DIR=web` |
| A step that can't fail (`--no-exit-code`, `\|\| true`, `continue-on-error: true`) | `HARNESS_KNIP_REPORT_ONLY=1` |
| `knip` in the repo's `devDependencies` | Nothing to set. The stage runs that Knip |
| `npx knip@6.40.0` or `pnpm dlx knip@6` with no knip devDependency | `HARNESS_KNIP_VERSION=6.40.0` (a full version) |
| A build or codegen step before Knip (`pnpm build` because a config imports built packages, `prisma generate`) | A `.har/hooks/pre-verify.sh` hook, or run it once in the slot after launch |
| Workflow or job `env:` values that a config Knip loads reads (a `next.config.ts` that validates its environment and exits) | Export the same names with CI's test values in `.har/harness.env` |
| `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable` before Knip | `HARNESS_INSTALL_CMD="npm ci"` when the launch install differs from CI's |

Write `HARNESS_KNIP_ARGS` without quotes. The stage passes each word to Knip
as it is and the shell does not expand globs in it, so `"packages/*"` in a
script becomes `--workspace packages/*`. A space between an option and its
value works, and so does `=`.

The stage sets these itself and refuses them in `HARNESS_KNIP_ARGS`:

- the reporter and output options (`--reporter`, `--reporter-options`,
  `--output-file`), since the stage reads Knip's JSON report;
- `--no-exit-code`, which is `HARNESS_KNIP_REPORT_ONLY=1`, and
  `--directory`, which is `HARNESS_KNIP_DIR`;
- the options that change files or keep running (`--fix`, `--fix-type`,
  `--allow-remove-files`, `--format`, `--watch`, `--suppress-all`,
  `--prune-suppressions`);
- the troubleshooting output (`--debug`, `--trace*`, `--memory*`,
  `--performance*`, `--duration`), `--help` and `--version`.

Other reporters CI adds for its own use (`--reporter github-actions`,
`--reporter markdown`) change nothing in what Knip finds, so leave them out.
A `knip-bun` script runs Knip with Bun, and the stage runs the same Knip
with Node.

Report to the person, without changing it, any CI setup that looks weak.
That includes a step that can't fail, `--max-issues` set above zero, long `ignore`,
`ignoreDependencies` or `ignoreFiles` lists in the config, whole issue types
turned off in `rules` or with `--exclude`, or a Knip job that runs only on a
schedule. When the repo doesn't run Knip, keep the defaults (every issue
type, Knip's own config file when there is one).
