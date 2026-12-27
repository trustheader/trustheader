#!/bin/sh
# migrate: apply pending D1 migrations and exit.
# serve: run every Worker in one workerd process.
# intake: run IMAP mailbox polling (default when IMAP_HOST is set) and optional SMTP listening.
set -eu
mode="${1:-serve}"
bundle="${BUNDLE_DIRECTORY:-/app/bundle}"
case "$mode" in
  migrate)
    node /app/compose/render.mjs migrate
    exec workerd test --experimental "$bundle/migrate.capnp"
    ;;
  serve)
    node /app/compose/render.mjs serve
    exec workerd serve --experimental "$bundle/serve.capnp"
    ;;
  intake)
    exec node /app/compose/intake/runner.mjs
    ;;
  *)
    echo "Usage: entrypoint.sh migrate|serve|intake" >&2
    exit 2
    ;;
esac
