#!/usr/bin/env bash
# plugin-ready station: install. Needs PLUGIN=<id> (or PLUGIN_PATH=<dir>) and HAR_SRC=<HAR checkout>.
exec node "$(dirname "${BASH_SOURCE[0]}")/plugin-ready.mjs" install
