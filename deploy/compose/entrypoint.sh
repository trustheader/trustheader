#!/bin/sh
# migrate: apply pending D1 migrations and exit. serve: run every service in one workerd process.
set -eu
mode="${1:-serve}"
bundle="${BUNDLE_DIRECTORY:-/app/bundle}"
node /app/compose/render.mjs "$mode"
case "$mode" in
  migrate) exec workerd test --experimental "$bundle/migrate.capnp" ;;
  serve) exec workerd serve --experimental "$bundle/serve.capnp" ;;
esac
