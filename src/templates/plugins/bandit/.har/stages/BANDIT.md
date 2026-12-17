# Bandit Python security lint: authoring & adaptation guide

The `python-sast` stage runs [Bandit](https://github.com/PyCQA/bandit) on every
Python file in the agent's work dir and fails when a finding reaches both the
severity and the confidence threshold. Bandit checks Python code for common
security mistakes: `subprocess` with `shell=True`, `pickle` and `yaml.load` on
untrusted data, weak hashes, hardcoded passwords, SQL built from strings,
`requests` without a timeout, and more (`B` rules).

## Prerequisite

Either of these:

- **`bandit` on PATH.** `pipx install bandit`, `uv tool install bandit`, or
  `pip install bandit` in the project's virtualenv. To use a binary that is not
  on PATH (`.venv/bin/bandit`, for example), set `HARNESS_BANDIT_BIN` in
  `.har/harness.env` to its absolute path. Reading `[tool.bandit]` from
  `pyproject.toml` needs Python 3.11 or later, or `pip install "bandit[toml]"`.
- **Docker running.** Bandit's own image (`ghcr.io/pycqa/bandit/bandit`) only
  has a moving `latest` tag, so without `bandit` on PATH the stage installs a
  pinned Bandit (and pinned dependencies) once with `pip install --target`
  into `~/.cache/har/bandit` (under `$XDG_CACHE_HOME` when that is set) and
  runs it in the official `python:3.14-slim` image.
  The first run pulls the image (about 250 MB on disk) and downloads about
  20 MB from pypi.org; later runs need no network (the scan container runs with
  `--network none`) and add about 2 seconds of container start. Delete the cache
  folder to reinstall.

The stage fails fast with install hints when neither is available. Bandit itself
sends nothing anywhere.

## Running

```bash
./.har/stages/python-sast.sh <agent-id>
```

The stage scans the files git sees in the work dir (tracked and new, `.gitignore`
respected) that end in `.py` or `.pyw`. HAR's own `.har/` folder is skipped. A
repo with no Python files passes with `files_checked: 0` without starting Bandit.

## Artifacts

Written to the **main repo root**, not the worktree:

| Path | Content |
|---|---|
| `.har/artifacts/python-sast/report.json` | Bandit JSON report (`results`, `errors`, `metrics`) |
| `.har/artifacts/python-sast/bandit.log` | Bandit's stderr, for tool errors |

The stage prints a JSON summary to stdout: `status`, `files_checked`,
`findings_count`, `failing_count`, `by_severity`, `nosec` (findings skipped by
`# nosec`), `parse_errors` (files Bandit could not parse, which are reported but
do not fail the stage) and the first 50 findings, failing ones first. Exit code
0 = pass, 1 = findings at or above the thresholds, or a tool error such as a bad
config (`status: "error"` and an `error` message in the JSON).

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
  that contains the text, so `tests` also skips `src/tests_util.py`.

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
