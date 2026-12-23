#!/usr/bin/env bash
# Run the plugin-ready verification pipeline (.har/lines/plugin-ready).
#
#   scripts/plugin-ready.sh <plugin-id>...        those bundled plugins
#   scripts/plugin-ready.sh --path <dir>...       plugins outside HAR (a folder with
#                                                 template.manifest.json and samples/)
#   scripts/plugin-ready.sh --changed <base-ref>  plugins changed since <base-ref>; all
#                                                 plugins with samples when the line changed
#   scripts/plugin-ready.sh --list --changed <base-ref>  print those plugin ids as a JSON
#                                                 array and run nothing (the CI matrix)
#   STATION=S2 scripts/plugin-ready.sh <id>       run stations S1 to S2 only
#   PLUGIN_READY_SLOT=3 scripts/plugin-ready.sh <id>  fixture slot (default 5)
#
# Needs a built CLI (npm run build) and Docker for plugins whose stage uses it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SAMPLES="tests/fixtures/plugin-samples"

# Plugins that shipped before this line and have no samples yet. Remove an id when
# its samples land; every other plugin must have them.
NO_SAMPLES_YET=" cypress gitleaks kerno playwright rocketsim semgrep sonarcloud ticket-review trivy "

LIST=0
if [ "${1:-}" = "--list" ]; then LIST=1; shift; fi

if [ "${1:-}" = "--path" ]; then
  shift
  [ "$LIST" = 0 ] || { echo "--list does not take --path" >&2; exit 2; }
  [ "$#" -gt 0 ] || { echo "Usage: scripts/plugin-ready.sh --path <dir>..." >&2; exit 2; }
  STATUS=0
  for dir in "$@"; do
    dir="$(cd "$dir" && pwd)" || { STATUS=1; continue; }
    echo "==> plugin-ready: $dir"
    PLUGIN_PATH="$dir" HAR_SRC="$ROOT" node "$ROOT/dist/index.js" pipeline gate ${STATION:+"$STATION"} --pipeline plugin-ready --repo "$ROOT" --rerun || STATUS=1
  done
  exit $STATUS
fi

if [ "${1:-}" = "--changed" ]; then
  BASE="${2:?Usage: scripts/plugin-ready.sh --changed <base-ref>}"
  CHANGED="$(git -C "$ROOT" diff --name-only "$BASE"...HEAD)"
  # The line's bundle, its installed copies (what the gate runs) or this script.
  if grep -qE '^(\.har/lines/plugin-ready/|\.har/stages/plugin-(ready\.mjs|[a-z]+\.sh)$|scripts/plugin-ready\.sh$)' <<<"$CHANGED"; then
    IDS="$(ls "$ROOT/$SAMPLES")"
  else
    IDS="$(printf '%s\n' "$CHANGED" | awk -F/ '($1"/"$2"/"$3 == "src/templates/plugins" || $1"/"$2"/"$3 == "'"$SAMPLES"'") && NF > 4 { print $4 }' | sort -u)"
  fi
else
  IDS="$*"
fi

# Plugins to run: bundled, and with samples unless they are listed above.
RUN=""
for id in $IDS; do
  [ -f "$ROOT/src/templates/plugins/$id/template.manifest.json" ] || { echo "==> $id: not a bundled plugin, skipped" >&2; continue; }
  if [ ! -d "$ROOT/$SAMPLES/$id" ] && [[ "$NO_SAMPLES_YET" == *" $id "* ]]; then
    echo "==> $id: no samples yet, skipped (add $SAMPLES/$id)" >&2
    continue
  fi
  RUN="$RUN $id"
done

if [ "$LIST" = 1 ]; then
  # shellcheck disable=SC2086
  node -e 'console.log(JSON.stringify(process.argv.slice(1)))' $RUN
  exit 0
fi

STATUS=0
for id in $RUN; do
  echo "==> plugin-ready: $id"
  PLUGIN="$id" HAR_SRC="$ROOT" node "$ROOT/dist/index.js" pipeline gate ${STATION:+"$STATION"} --pipeline plugin-ready --repo "$ROOT" --rerun || STATUS=1
done
[ -n "$RUN" ] || echo "No plugins to check."
exit $STATUS
