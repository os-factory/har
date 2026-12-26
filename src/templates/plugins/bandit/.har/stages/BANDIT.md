# Bandit Python security lint: authoring & adaptation guide

The `python-sast` stage runs [Bandit](https://github.com/PyCQA/bandit) on the
Python files in the agent's work dir and fails when a finding reaches both the
severity and the confidence threshold. Bandit checks Python code for common
security mistakes: `subprocess` with `shell=True`, `pickle` and `yaml.load` on
untrusted data, weak hashes, hardcoded passwords, SQL built from strings,
`requests` without a timeout, and more (`B` rules).

## Prerequisite

Either of these:

- **`bandit` on PATH, at `HARNESS_BANDIT_VERSION`** (default 1.9.4).
  `pipx install bandit==1.9.4`, `uv tool install bandit@1.9.4`, or
  `pip install bandit==1.9.4` in the project's virtualenv. To use a binary that
  is not on PATH (`.venv/bin/bandit`, for example), set `HARNESS_BANDIT_BIN` in
  `.har/harness.env` to its absolute path. An installed Bandit at another
  version is not used, and when `HARNESS_BANDIT_PYTHON` is set, neither is one
  running on another Python; the stage logs why and uses Docker. Reading
  `[tool.bandit]` from `pyproject.toml` needs Python 3.11 or later, or
  `pip install "bandit[toml]"`.
- **Docker running.** Bandit's own image (`ghcr.io/pycqa/bandit/bandit`) only
  has a moving `latest` tag, so the stage installs Bandit once with
  `pip install --target` into `~/.cache/har/bandit` (under `$XDG_CACHE_HOME`
  when that is set) and runs it in the official `python:<HARNESS_BANDIT_PYTHON>-slim`
  image (default `python:3.14-slim`). The default Bandit is installed with
  pinned dependencies; another version or Python resolves `bandit==<version>`
  from PyPI. The first run pulls the image (about 250 MB on disk) and downloads
  about 20 MB from pypi.org; later runs need no network (the scan container runs
  with `--network none`) and add about 2 seconds of container start. The scan
  container is limited to `HARNESS_BANDIT_MEMORY_MB` (default 2048) and 2 CPUs.
  Delete the cache folder to reinstall.

The stage fails fast with install hints when neither is available. Bandit itself
sends nothing anywhere.

## Running

```bash
./.har/stages/python-sast.sh <agent-id>
```

The stage scans the files git sees in the work dir (tracked and new, `.gitignore`
respected) that end in `.py` or `.pyw`, under the folders in
`HARNESS_BANDIT_PATHS` (default `.`, the whole repo). HAR's own `.har/` folder is
skipped. A repo with no Python files passes with `files_checked: 0` without
starting Bandit.

Bandit's excludes match file names as Bandit sees them, and that depends on how
it was started:

| `HARNESS_BANDIT_PATHS` | Like | Bandit sees |
|---|---|---|
| `.` (default) | `bandit -r .` | `./app/x.py` |
| `app tests` | `bandit -r app tests` | `app/x.py`, `tests/test_x.py` |
| `*` | `bandit -r *`, or the pre-commit hook | `app/x.py` for every file |

So `exclude: ./tests` in `.bandit` skips tests with `.`, and `exclude: tests`
skips them with `*` or `tests`. Folders in `exclude_dirs` (YAML or TOML) match
any path containing the text, in every form.

Bandit's built-in excludes (`.git`, `CVS`, `.tox`, `__pycache__` and others)
also match any path containing the text. In a HAR slot `.git` is a file, so they
would drop `.github/` scripts and files such as `CVSExport.py`. The stage turns
them off, since git already leaves out what they are for. Excludes the repo sets
itself (`exclude` in the `.bandit` file in use, or `-x` in
`HARNESS_BANDIT_ARGS`) still apply.

A file Bandit can't parse or scan fails the stage as an error that names it, with
the reason. Bandit itself reports these and still passes. The usual cause is a
Python version mismatch: code that needs a newer Python than the image (set
`HARNESS_BANDIT_PYTHON`), or an older Bandit that crashes on a newer Python (set
`HARNESS_BANDIT_PYTHON` to one it supports). Files that are not meant to parse,
such as templates, go in an exclude.

## Artifacts

Written to the slot's work dir, so each slot keeps its own:

| Path | Content |
|---|---|
| `.har/artifacts/python-sast/report.json` | Bandit JSON report: the `results` at or above the thresholds, every `error`, `below_threshold` (how many results were left out) and the metric totals |
| `.har/artifacts/python-sast/bandit.log` | Bandit's stderr, for tool errors |

The stage prints a JSON summary to stdout: `status`, the `version`, `python`,
`paths`, `config` and `extra_args` it ran with, `files_found`, `files_checked`
(files Bandit actually checked), `findings_count`, `failing_count`,
`below_threshold`, `by_severity`, `nosec` (findings skipped by `# nosec`),
`parse_errors` and the first 50 findings, failing ones first. Exit code
0 = pass, 1 = findings at or above the thresholds, or an error such as a bad
config or a file Bandit could not check (`status: "error"` and an `error` message
in the JSON).

## Tuning what fails

- **Thresholds.** `HARNESS_BANDIT_SEVERITY` and `HARNESS_BANDIT_CONFIDENCE` in
  `.har/harness.env`: `low`, `medium` (default) or `high`. A finding fails the
  stage when its severity and its confidence both reach their threshold. The rest
  stay in the report.
- **One line.** Add `# nosec B324` at the end of the line (name the rule, so a
  new finding on the same line still shows). Bandit counts these in `nosec`.
- **A rule everywhere, or a folder.** Put Bandit's config at the repo root. The
  stage passes it to Bandit in both runner modes:
  - `.bandit` (INI), for example:

    ```ini
    [bandit]
    skips: B101,B311
    exclude: ./tests,./scripts/legacy
    ```

  - `bandit.yaml` or `bandit.yml`, for example `skips: ["B101"]` and
    `exclude_dirs: ["tests"]`.
  - `[tool.bandit]` in `pyproject.toml`, with the same keys as the YAML file.
    It is used only when there is no `bandit.yaml` or `bandit.yml`.

  `.bandit` combines with one of the other files. `exclude_dirs` matches any path
  that contains the text, so `tests` also skips `src/tests_util.py`. The stage
  also finds `.bandit.yml`, `.bandit.yaml` and `bandit.toml` at the root; a
  config anywhere else goes in `HARNESS_BANDIT_CONFIG`.
- **Report only.** `HARNESS_BANDIT_REPORT_ONLY=1` reports findings at the
  thresholds without failing the stage, for a repo whose CI does the same. Files
  Bandit can't check still fail it.

## Running it like the repo's CI

When the repo already runs Bandit (a workflow step, the `PyCQA/bandit-action`
action, a Makefile or tox target, or a pre-commit hook), its CI decides how this
stage is set up. This takes priority over any general instruction to make the
stage pass. Copy the CI setup into `.har/harness.env`:

| In CI | Setting |
|---|---|
| `bandit -r src tests` (the folders or files after `-r`), the action's `targets:` | `HARNESS_BANDIT_PATHS="src tests"` (`.` for `-r .`) |
| The pre-commit hook (file names without `./`) | `HARNESS_BANDIT_PATHS="*"` |
| `-l`, `-ll`, `-lll` or `--severity-level`; the action's `severity:` | `HARNESS_BANDIT_SEVERITY=low`, `medium` or `high` (`-ll` is medium) |
| `-i`, `-ii`, `-iii` or `--confidence-level`; the action's `confidence:` | `HARNESS_BANDIT_CONFIDENCE=low`, `medium` or `high` (`-iii` is high) |
| No `-l` or `-i` (Bandit reports everything) | `HARNESS_BANDIT_SEVERITY=low` and `HARNESS_BANDIT_CONFIDENCE=low` |
| `-c pyproject.toml` or `-c path/bandit.yaml` | `HARNESS_BANDIT_CONFIG=pyproject.toml` (`none` when CI passes no config) |
| `-x`, `-s`, `-t`, `-p`, `--ini`, `--ignore-nosec` | `HARNESS_BANDIT_ARGS="-x ./tests -s B101"` |
| A pinned Bandit (`bandit==1.8.6`, `rev: 1.8.6` in pre-commit) | `HARNESS_BANDIT_VERSION=1.8.6` |
| The Python CI runs Bandit on (`setup-python`, the project's `requires-python`) | `HARNESS_BANDIT_PYTHON=3.12` |
| A step that can't fail (`\|\| true`, `--exit-zero`, `continue-on-error`) | `HARNESS_BANDIT_REPORT_ONLY=1` |

`PyCQA/bandit-action` runs `bandit -r` on its `targets:` (default `.`), so copy
its inputs the same way. A pre-commit hook's `exclude:` regex becomes `-x` in
`HARNESS_BANDIT_ARGS`, written as Bandit sees the paths. The options for output,
reports and thresholds are refused in `HARNESS_BANDIT_ARGS`, since the stage sets
those itself.

Report to the person, without changing it, any CI setup that looks weak: a step
that can't fail, whole folders of application code excluded, many rules
skipped, or a config file CI points at that doesn't exist. When the repo doesn't
run Bandit, keep the defaults.

## Bandit or Semgrep

Both find Python security bugs, and Semgrep's Python rules cover most of Bandit's
checks. Pick by what the repository needs:

- **Bandit** for a Python repository that wants a small, offline check with no
  account, no rule downloads and no telemetry. It reads one file at a time, so it
  is fast and predictable.
- **Semgrep** (`har env add-plugin semgrep`) for several languages in one scan,
  for custom rules, or for taint rules that follow untrusted data to where it is
  used. Its registry rulesets need network access.

Running both is fine. They report some of the same lines, each suppressed with its
own comment (`# nosec` for Bandit, `# nosemgrep` for Semgrep).
