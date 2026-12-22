#!/bin/sh
# migrate: apply pending D1 migrations and exit. serve: run every service in one workerd process.
set -eu
mode="${1:-serve}"
node /app/compose/render.mjs "$mode"
case "$mode" in
  migrate) exec workerd test --experimental /app/bundle/migrate.capnp ;;
  serve) exec workerd serve --experimental /app/bundle/serve.capnp ;;
esac
