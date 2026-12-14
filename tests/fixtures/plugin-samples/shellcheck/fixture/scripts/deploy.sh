#!/usr/bin/env bash
set -euo pipefail
target="${1:-staging}"
cd "$(dirname "$0")" || exit 1
echo "Deploying to ${target}"
