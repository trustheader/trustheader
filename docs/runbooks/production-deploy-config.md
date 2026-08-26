# Production Wrangler configuration path

Production Wrangler commands must use a neutral working directory and an explicit configuration
path. Wrangler can discover `.wrangler/deploy/config.json` after local development; that generated
file is local tooling state and is never production authority.

For a local production preflight, resolve the repository path first and run each environment from
`/tmp`:

```sh
repo_root="$(git rev-parse --show-toplevel)"
npx wrangler deploy --dry-run \
  --cwd /tmp \
  --config "$repo_root/wrangler.jsonc" \
  --env <worker-environment>
```

The checked-in CI deploy resolves deployment-only identifiers into an ephemeral file under the
runner's scratch directory. Its commands use that same scratch directory as `--cwd` and pass the
resolved file explicitly:

```sh
npx wrangler deploy --dry-run \
  --cwd "$RUNNER_TEMP" \
  --config "$RUNNER_TEMP/wrangler.resolved.json" \
  --env <worker-environment>
```

Apply the same path rule to `wrangler versions upload`, `wrangler versions deploy`, and remote D1
migration commands. Every such invocation needs exactly one `--cwd` and exactly one `--config`; the
working directory must be `/tmp` locally or `$RUNNER_TEMP` in CI, and the config must be an explicit
absolute repository or resolved configuration path. Do not rely on the current directory, a relative
`wrangler.jsonc`, `--env`, or Wrangler's automatic discovery.

`npm run gate` runs `npm run policy:check`, which checks the checked-in production package and
workflow invocations before the deploy dry-run. If the policy check fails, stop and inspect the
command rather than deleting or reusing a generated configuration blindly.
