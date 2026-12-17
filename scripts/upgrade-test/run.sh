#!/usr/bin/env bash
# Upgrade test: a 1.x user (default 1.31.0, the last 1.x on npm) upgrades to
# the 2.0 CLI under test, in a sandbox that cannot reach the real machine.
#
#   scripts/upgrade-test/run.sh                        # 2.0 = @osfactory/har@latest
#   scripts/upgrade-test/run.sh --to 2.0.0             # 2.0 = a published version
#   scripts/upgrade-test/run.sh --to local             # 2.0 = a build of this checkout
#   scripts/upgrade-test/run.sh --to ./osfactory-har-2.0.0.tgz
#   scripts/upgrade-test/run.sh --from 1.31.0 --scenario declined --keep
#
# Isolation: every har, npm and git command runs under `env -i` with a temp
# HOME, a private npm prefix and cache, a minimal PATH (node, npm, git, a
# `docker` stub that only logs and fails) and HAR_CONTROL_DISABLED=true with a
# dead HAR_CONTROL_API_URL, so no Mission Control container or port is touched.
# The real HOME's agent settings, ~/.har and ~/.gitconfig are fingerprinted
# before and after; any difference fails the run.
#
# Scenarios (default: all):
#   declined       1.x onboarded with telemetry off, so no agent hooks. 2.0 then
#                  runs with telemetry on: it must not write agent settings
#                  without consent.
#   grandfathered  1.x onboarded with telemetry on, so 1.x registered its hooks.
#                  2.0 counts that as consent and must print every change it
#                  makes to agent settings, keeping the user's own content.
#
# Each check is PASS, FAIL, N/A or PENDING. PENDING is a check that waits for
# a tracked change (#640: maintain announces 2.0 and asks before turning
# features on); its failure is reported but does not fail the run. Exit 0 when
# nothing FAILs.
set -euo pipefail

FROM=1.31.0
TO=latest
SCENARIO=all
KEEP=0
INNER=0
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM=$2; shift 2 ;;
    --to) TO=$2; shift 2 ;;
    --scenario) SCENARIO=$2; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --inner) INNER=1; shift ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
REPO_ROOT=$(cd "$(dirname "$0")/../.." && pwd)

# ---------------------------------------------------------------------------
# Inner stage: runs under env -i, inside the sandbox.
# ---------------------------------------------------------------------------
if [ "$INNER" = 1 ]; then
  : "${UPGRADE_TEST_SBX:?}" "${UPGRADE_TEST_TARBALL:?}" "${UPGRADE_TEST_REAL_HOME:?}"
  SBX=$UPGRADE_TEST_SBX
  LOGS=$SBX/logs
  RESULTS=$SBX/results.tsv
  mkdir -p "$LOGS"

  fatal() { echo "FATAL: $*" >&2; exit 3; }
  # Out of any checkout: a har run inside a HAR source tree hands off to it.
  cd "$HOME"
  # Never run anything until the sandbox is proven to be the home.
  [ "$HOME" = "$SBX/home" ] || fatal "HOME is $HOME, not the sandbox"
  [ "$(node -p 'require("os").homedir()')" = "$SBX/home" ] || fatal "os.homedir() is not the sandbox HOME"
  [ "$HOME" != "$UPGRADE_TEST_REAL_HOME" ] || fatal "sandbox HOME is the real HOME"
  [ "$(command -v docker)" = "$SBX/bin/docker" ] || fatal "docker is not the stub"
  [ -z "$(command -v har || true)" ] || fatal "a har is already on PATH: $(command -v har)"
  [ -z "$(command -v git-factory || true)" ] || fatal "a git-factory is on PATH"
  [ "${HAR_CONTROL_DISABLED:-}" = true ] || fatal "HAR_CONTROL_DISABLED is not true"

  SCEN=${UPGRADE_TEST_SCENARIO:?}
  check() { # check <id> <PASS|FAIL|N/A> <description> [pending-ref]
    local id=$1 status=$2 desc=$3 pending=${4:-}
    if [ "$status" = FAIL ] && [ -n "$pending" ]; then status="PENDING($pending)"; fi
    printf '%s\t%s\t%s\t%s\n' "$SCEN" "$id" "$status" "$desc" >> "$RESULTS"
    printf '  %-16s %-8s %s\n' "$status" "$id" "$desc"
  }
  # step <name> <cmd…>: run, log, never abort; exit code in $RC.
  step() {
    local name=$1; shift
    echo "==> [$SCEN] $name: $*" | tee -a "$LOGS/$SCEN.all.log" >/dev/null
    set +e
    "$@" > "$LOGS/$SCEN.$name.log" 2>&1 < /dev/null
    RC=$?
    set -e
    cat "$LOGS/$SCEN.$name.log" >> "$LOGS/$SCEN.all.log"
    echo "    exit $RC" >> "$LOGS/$SCEN.all.log"
    printf '    %-28s exit %s\n' "$name" "$RC"
  }
  must() { step "$@"; [ "$RC" = 0 ] || { tail -30 "$LOGS/$SCEN.$1.log"; fatal "step $1 failed (exit $RC)"; }; }
  out() { cat "$LOGS/$SCEN.$1.log"; }
  # ANSI-free grep over one step's output
  has() { sed 's/\x1b\[[0-9;]*m//g' "$LOGS/$SCEN.$1.log" | grep -qiE -- "$2"; }

  git config --global user.name "HAR upgrade test"
  git config --global user.email "upgrade-test@example.invalid"
  git config --global init.defaultBranch main

  # The user's own agent settings, before any HAR: unknown keys, a hook of
  # theirs, 4-space indentation.
  mkdir -p "$HOME/.claude" "$HOME/.codex"
  printf '{\n    "model": "opus",\n    "permissions": { "allow": ["Bash(git status)"] },\n    "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "say done" }] }] }\n}\n' > "$HOME/.claude/settings.json"
  printf '{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"echo hi"}]}]},"x":1}' > "$HOME/.codex/hooks.json"
  AGENT_FILES=".claude/settings.json .codex/hooks.json .cursor/hooks.json"
  snapshot_agents() { for f in $AGENT_FILES; do if [ -e "$HOME/$f" ]; then sha256sum "$HOME/$f" | cut -d' ' -f1; else echo absent; fi; done; }

  echo "--- [$SCEN] 1.x: @osfactory/har@$FROM"
  must install-1x npm install -g "@osfactory/har@$FROM"
  must version-1x har --version
  [ "$(out version-1x | tail -1)" = "$FROM" ] || fatal "har --version is not $FROM"

  REPO=$HOME/tiny
  mkdir -p "$REPO" && cd "$REPO"
  git init -q
  printf '# tiny\n' > README.md
  cat > package.json <<'JSON'
{
  "name": "tiny",
  "version": "0.0.0",
  "private": true,
  "scripts": {
    "typecheck": "node -e \"process.exit(0)\"",
    "lint": "node -e \"process.exit(0)\"",
    "test": "node -e \"console.log('ok')\""
  }
}
JSON
  printf 'module.exports = 1;\n' > index.js
  git add -A && git commit -qm "init"

  if [ "$SCEN" = declined ]; then TELEMETRY_1X=off; else TELEMETRY_1X=usage; fi
  must onboard-1x har onboard --yes --profile cli --no-control --no-plugins --skip-guide \
    --no-agents --no-cursor-rule --telemetry "$TELEMETRY_1X"
  # The gate as this user configured it: warn everywhere, not the default.
  node -e '
    const fs = require("fs"); const f = ".har/stages.json";
    const d = JSON.parse(fs.readFileSync(f, "utf8"));
    d.commitGate = { enabled: true, mode: "warn", scope: "all" };
    fs.writeFileSync(f, JSON.stringify(d, null, 2) + "\n");'
  GATE_BEFORE=$(node -p 'JSON.stringify(require("./.har/stages.json").commitGate)')
  HAD_RUNNER=no; [ -f .har/lib/verify-runner.mjs ] && HAD_RUNNER=yes
  git add -A && must commit-harness-1x git commit -qm "chore: add HAR harness"

  must launch-1x har env launch 1
  WORK1=$(sed 's/\x1b\[[0-9;]*m//g' "$LOGS/$SCEN.launch-1x.log" | sed -n 's/.*make ALL file edits under: //p' | tail -1)
  [ -d "$WORK1" ] || fatal "no slot work dir in the 1.x launch output"
  printf 'module.exports = 2;\n' > "$WORK1/index.js"
  (cd "$WORK1" && git add -A)
  must verify-1x har env verify 1 --full
  step commit-1x git -C "$WORK1" commit -m "feat: two (1.x)"
  [ "$RC" = 0 ] || fatal "1.x slot commit failed"
  must teardown-1x har env teardown 1
  AGENTS_AFTER_1X=$(snapshot_agents)

  echo "--- [$SCEN] 2.0: $(basename "$UPGRADE_TEST_TARBALL")"
  must install-20 npm install -g "$UPGRADE_TEST_TARBALL"
  must version-20 har --version
  echo "    2.0 under test: $(out version-20 | tail -1)"
  case "$(out version-20 | tail -1)" in 1.*) fatal "the CLI under test is $(out version-20 | tail -1), not 2.x: pass --to local or --to <2.x version>" ;; esac

  # From here on, telemetry is on for the 2.0 commands: with consent unset
  # (declined), nothing may write the agents' settings.
  if [ "$SCEN" = declined ]; then export HAR_TELEMETRY=usage; fi
  # A 1.x variable this user still exports; 2.0 no longer reads it.
  export HAR_SYNC_OVERLAP_MS=60000

  must maintain-20 har env maintain --yes
  git add -A
  step commit-maintain-20 git commit -qm "chore: har env maintain (2.0)"
  must launch-20 har env launch 1
  WORK2=$(sed 's/\x1b\[[0-9;]*m//g' "$LOGS/$SCEN.launch-20.log" | sed -n 's/.*make ALL file edits under: //p' | tail -1)
  [ -d "$WORK2" ] || fatal "no slot work dir in the 2.0 launch output"
  printf 'module.exports = 3;\n' > "$WORK2/index.js"
  (cd "$WORK2" && git add -A)
  step verify-20 har env verify 1 --full
  VERIFY20_RC=$RC
  step commit-20 git -C "$WORK2" commit -m "feat: three (2.0)"
  COMMIT20_RC=$RC
  step telemetry-status-20 har telemetry status
  step sync-full-20 har control sync --full
  SYNC_FULL_RC=$RC
  step sync-cloud-20 har control sync --cloud
  SYNC_CLOUD_RC=$RC
  step line-status-20 har pipeline status
  LINE_STATUS_RC=$RC
  AGENTS_AFTER_20=$(snapshot_agents)
  TWO_OUT=$(for s in maintain-20 commit-maintain-20 launch-20 verify-20 commit-20; do sed 's/\x1b\[[0-9;]*m//g' "$LOGS/$SCEN.$s.log"; done)
  two_has() { printf '%s' "$TWO_OUT" | grep -qiE -- "$1"; }

  echo "--- [$SCEN] checks"
  # The upgrade path works.
  check flow-verify "$([ "$VERIFY20_RC" = 0 ] && echo PASS || echo FAIL)" "2.0 verify --full passes on the 1.x harness after maintain"
  check flow-commit "$([ "$COMMIT20_RC" = 0 ] && echo PASS || echo FAIL)" "2.0 slot commit goes through the gate"

  # Proofs stay off.
  if git -C "$REPO" show-ref --verify --quiet refs/notes/factory; then n=FAIL; else n=PASS; fi
  check proofs-notes "$n" "no refs/notes/factory"
  if git -C "$REPO" log -1 --format=%B "$(git -C "$WORK2" rev-parse HEAD)" | grep -qE '^(Factory-Run|Factory-Attestation|Work-Unit):'; then n=FAIL; else n=PASS; fi
  check proofs-trailers "$n" "no Factory-* or Work-Unit trailers on the 2.0 commit"
  if ls "$REPO/.har/validations/"*.attestation.json >/dev/null 2>&1; then n=FAIL; else n=PASS; fi
  check proofs-attest "$n" "no attestation written by verify"
  if [ -e "$HOME/.har/factory-proof" ]; then n=FAIL; else n=PASS; fi
  check proofs-install "$n" "~/.har/factory-proof not installed"
  if grep -qE '^HAR_FACTORY_PROOF=(notes|notes\+trailers)' "$REPO/.har/harness.env"; then n=FAIL; else n=PASS; fi
  check proofs-mode "$n" "harness.env does not turn proofs on"

  # The gate stays as configured.
  GATE_AFTER=$(cd "$REPO" && node -p 'JSON.stringify(require("./.har/stages.json").commitGate)')
  check gate-kept "$([ "$GATE_AFTER" = "$GATE_BEFORE" ] && echo PASS || echo FAIL)" \
    "commitGate unchanged by maintain --yes ($GATE_BEFORE -> $GATE_AFTER)" "#640"

  # Agent settings and consent.
  CONSENT=$(node -e '
    try { const t = JSON.parse(require("fs").readFileSync(process.env.HOME + "/.har/telemetry.json", "utf8"));
      const c = t.agentHooks || {}; console.log((c.consent || "unset") + "/" + (c.origin || "-")); }
    catch { console.log("unset/-"); }')
  if [ "$SCEN" = declined ]; then
    check consent-files "$([ "$AGENTS_AFTER_20" = "$AGENTS_AFTER_1X" ] && echo PASS || echo FAIL)" \
      "no agent settings file written without consent (byte for byte)"
    check consent-state "$(case $CONSENT in granted/*) echo FAIL ;; *) echo PASS ;; esac)" "no consent recorded by the upgrade ($CONSENT)"
  else
    check consent-state "$([ "$CONSENT" = granted/grandfathered ] && echo PASS || echo FAIL)" "1.x hooks recorded as consent ($CONSENT)"
    changed_unannounced=""
    i=0; for f in $AGENT_FILES; do i=$((i+1))
      a=$(printf '%s\n' "$AGENTS_AFTER_1X" | sed -n "${i}p"); b=$(printf '%s\n' "$AGENTS_AFTER_20" | sed -n "${i}p")
      if [ "$a" != "$b" ] && ! two_has "Changed ~/$f"; then changed_unannounced="$changed_unannounced $f"; fi
    done
    check consent-diff "$([ -z "$changed_unannounced" ] && echo PASS || echo FAIL)" \
      "every agent settings file 2.0 changed is announced${changed_unannounced:+ (silent:$changed_unannounced)}"
  fi
  check user-content "$(grep -q '"model": "opus"' "$HOME/.claude/settings.json" && grep -q 'say done' "$HOME/.claude/settings.json" && grep -q 'echo hi' "$HOME/.codex/hooks.json" && echo PASS || echo FAIL)" \
    "the user's own keys and hooks are kept"

  # Breaking-change rows that apply to this repository show up in the output.
  if [ "$HAD_RUNNER" = yes ]; then
    check row-runner "$([ ! -e "$REPO/.har/lib/verify-runner.mjs" ] && two_has 'verify-runner\.mjs' && echo PASS || echo FAIL)" \
      "verify-runner.mjs: removed by maintain, and said so"
  else
    check row-runner N/A "verify-runner.mjs: the 1.x harness had none"
  fi
  check row-sync-full "$([ "$SYNC_FULL_RC" != 0 ] && has sync-full-20 'Unknown argument: full' && echo PASS || echo FAIL)" \
    "har control sync --full fails with Unknown argument"
  check row-sync-cloud "$([ "$SYNC_CLOUD_RC" != 0 ] && has sync-cloud-20 'removed in 2\.0' && echo PASS || echo FAIL)" \
    "har control sync --cloud fails with a pointer"
  check row-line-status "$([ "$LINE_STATUS_RC" != 0 ] && has line-status-20 'describe' && echo PASS || echo FAIL)" \
    "har pipeline status (1.31) fails; describe is listed"
  check row-proofs "$(two_has 'proofs not enabled' && echo PASS || echo FAIL)" "launch says proofs are off and how to enable them"
  if [ "$SCEN" = declined ]; then
    check row-consent "$(two_has 'Telemetry hooks are not installed' && echo PASS || echo FAIL)" "launch says hooks are not installed and how to enable"
  else
    check row-consent "$(two_has 'Changed ~/|already up to date|otel-hook' && echo PASS || echo FAIL)" "launch reports the hook upgrade"
  fi
  check row-env-vars "$(two_has 'HAR_SYNC_OVERLAP_MS' && echo PASS || echo FAIL)" "a removed HAR_* variable that is set is named" "#640"
  check row-verify "$(two_has '30.?min|time limit|timeoutMs' && echo PASS || echo FAIL)" "verify changes (time limit, signals, stdin) are announced" "#640"
  check row-announce "$(two_has 'upgrading-to-2-0' && echo PASS || echo FAIL)" "maintain announces 2.0 with the guide's link" "#640"
  check row-hq N/A "Kerno re-login: the sandbox never logs in"
  check row-control N/A "Mission Control upgrade: disabled in the sandbox (covered by tests/launch-outdated-control-cli.test.ts)"
  check docker-untouched "$([ ! -s "$SBX/docker-calls.log" ] || ! grep -qE 'docker (rm|run|pull|stop|kill)' "$SBX/docker-calls.log" && echo PASS || echo FAIL)" \
    "no docker pull/run/rm (stub log: $(wc -l < "$SBX/docker-calls.log" 2>/dev/null || echo 0) calls)"
  exit 0
fi

# ---------------------------------------------------------------------------
# Outer stage: fingerprint the real HOME, build the sandbox, run each scenario.
# ---------------------------------------------------------------------------
REAL_HOME=$HOME
fingerprint() {
  for f in .claude/settings.json .codex/hooks.json .cursor/hooks.json .har/telemetry.json .gitconfig; do
    if [ -e "$REAL_HOME/$f" ]; then sha256sum "$REAL_HOME/$f"; else echo "absent $REAL_HOME/$f"; fi
  done
  # ~/.har outside the directories live agent sessions write to all the time.
  (cd "$REAL_HOME" 2>/dev/null && find .har -path .har/otel-hooks/state -prune -o -path .har/queue -prune \
    -o -path .har/spool -prune -o -path .har/sessions -prune -o -type f -printf '%p %s %T@\n' 2>/dev/null | sort) || true
}
BEFORE=$(fingerprint)

ROOT=$(mktemp -d "${TMPDIR:-/tmp}/har-upgrade-test.XXXXXX")
echo "sandbox: $ROOT"
NODE=$(command -v node); NODE=$(readlink -f "$NODE")
NPM=$(readlink -f "$(command -v npm)")
GIT=$(readlink -f "$(command -v git)")
mkbin() { # mkbin <dir> <docker log>
  mkdir -p "$1"
  ln -sf "$NODE" "$1/node"; ln -sf "$NPM" "$1/npm"; ln -sf "$GIT" "$1/git"
  printf '#!/bin/sh\necho "docker $*" >> "%s"\nexit 1\n' "$2" > "$1/docker"; chmod +x "$1/docker"
}
sandbox_env() { # sandbox_env <sbx> <cmd…>
  local sbx=$1; shift
  env -i HOME="$sbx/home" PATH="$sbx/prefix/bin:$sbx/bin:/usr/bin:/bin" TMPDIR="$sbx/tmp" LANG=C.UTF-8 \
    npm_config_prefix="$sbx/prefix" npm_config_cache="$sbx/npm-cache" npm_config_update_notifier=false \
    npm_config_fund=false npm_config_audit=false GIT_CONFIG_NOSYSTEM=1 \
    HAR_CONTROL_DISABLED=true HAR_CONTROL_API_URL=http://127.0.0.1:9 HAR_ERROR_REPORTING=0 \
    "$@"
}

if [ "$TO" = local ]; then
  echo "building the 2.0 CLI under test from $REPO_ROOT"
  B=$ROOT/build; mkdir -p "$B/home" "$B/tmp" "$B/out"; mkbin "$B/bin" "$B/docker-calls.log"
  (cd "$REPO_ROOT" && sandbox_env "$B" node scripts/build.mjs >/dev/null)
  (cd "$REPO_ROOT" && sandbox_env "$B" npm pack --ignore-scripts --pack-destination "$B/out" >/dev/null 2>&1)
  TARBALL=$(ls "$B"/out/*.tgz)
elif [ -f "$TO" ]; then
  TARBALL=$(readlink -f "$TO")
else
  TARBALL="@osfactory/har@$TO"
fi

case $SCENARIO in all) SCENARIOS="declined grandfathered" ;; *) SCENARIOS=$SCENARIO ;; esac
: > "$ROOT/results.tsv"
for scen in $SCENARIOS; do
  S=$ROOT/$scen
  mkdir -p "$S/home" "$S/tmp" "$S/prefix"; mkbin "$S/bin" "$S/docker-calls.log"
  echo "=== scenario: $scen"
  set +e
  sandbox_env "$S" UPGRADE_TEST_SBX="$S" UPGRADE_TEST_TARBALL="$TARBALL" UPGRADE_TEST_REAL_HOME="$REAL_HOME" \
    UPGRADE_TEST_SCENARIO="$scen" bash "$SELF" --inner --from "$FROM"
  rc=$?
  set -e
  cat "$S/results.tsv" >> "$ROOT/results.tsv" 2>/dev/null || true
  [ "$rc" = 0 ] || printf '%s\tscenario\tFAIL\tinner stage aborted (exit %s), see %s/logs\n' "$scen" "$rc" "$S" >> "$ROOT/results.tsv"
done

AFTER=$(fingerprint)
if [ "$BEFORE" = "$AFTER" ]; then
  printf 'all\treal-home\tPASS\treal HOME untouched (agent settings, ~/.har, ~/.gitconfig)\n' >> "$ROOT/results.tsv"
else
  printf 'all\treal-home\tFAIL\treal HOME changed: %s\n' "$(diff <(echo "$BEFORE") <(echo "$AFTER") | head -5 | tr '\n' ' ')" >> "$ROOT/results.tsv"
fi

echo
echo "=== results ($FROM -> $(basename "$TARBALL"))"
awk -F'\t' '{ printf "%-14s %-18s %-14s %s\n", $1, $2, $3, $4 }' "$ROOT/results.tsv"
FAILS=$(awk -F'\t' '$3 == "FAIL"' "$ROOT/results.tsv" | wc -l)
PENDING=$(awk -F'\t' '$3 ~ /^PENDING/' "$ROOT/results.tsv" | wc -l)
echo "failed: $FAILS, pending: $PENDING  (logs: $ROOT/<scenario>/logs)"
if [ "$KEEP" = 0 ] && [ "$FAILS" = 0 ]; then rm -rf "$ROOT"; fi
[ "$FAILS" = 0 ]
