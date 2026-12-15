#!/usr/bin/env bash
# plugin-ready station: behaviour. Needs PLUGIN=<id> and HAR_SRC=<HAR checkout>.
exec node "$(dirname "${BASH_SOURCE[0]}")/plugin-ready.mjs" behaviour
