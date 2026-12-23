---
kind: guide
reader: operator
---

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

The operator's deployment workflow resolves deployment-only identifiers into an ephemeral file under the
runner's scratch directory. Its commands use that same scratch directory as `--cwd` and pass the
resolved file explicitly:

```sh
npx wrangler deploy --dry-run \
  --cwd "$RUNNER_TEMP" \
  --config "$RUNNER_TEMP/wrangler.resolved.json" \
  --env <worker-environment>
```

Apply the same path rule to `wrangler deploy`, `wrangler versions upload`, `wrangler versions deploy`, and remote D1
migration commands. Every such invocation needs exactly one `--cwd` and exactly one `--config`; the
working directory must be `/tmp` locally or `$RUNNER_TEMP` in CI, and the config must be an explicit
absolute repository or resolved configuration path. Do not rely on the current directory, a relative
`wrangler.jsonc`, `--env`, or Wrangler's automatic discovery.

`just check` runs `just policy-check`, which rejects any production Wrangler command in this
repository's package scripts and workflows. The operations repository applies the path rule above to
its own workflow. If the policy check fails, stop and inspect the
command rather than deleting or reusing a generated configuration blindly.

## One-off classic zone-route creation

Classic zone routes are deliberately outside routine CI changes. The deployment workflow reads back the
cron, classic-route, and custom-domain sets for all nine Worker environments and fails on drift. The
`smtp_probe` Container Worker is built and rolled out with `wrangler deploy`; `versions upload` does
not publish Container images. Use this procedure for a deliberate, attended route create, change, or
removal; it is not a request for CI classic-route write authority.

### Prerequisites

1. Put the complete desired `routes` list for the target Worker environment in the private
   production configuration. A classic route is shaped like this:

   ```jsonc
   {
     "pattern": "<zone>/<path>/*",
     "zone_name": "<zone>"
   }
   ```

   `zone_id` may be used instead of `zone_name`. Keep every other desired classic route in the list:
   Wrangler's route update replaces that Worker's classic-route list, so omitting an existing route
   can remove it. If the environment also declares custom-domain entries, they are reconciled by the
   same command and must remain in the desired list.
2. Confirm that the target zone is active and proxied, the Worker already exists, and the attended
   operator identity has the necessary Workers Routes write permission limited to that zone. Do not
   add that write permission to the CI token. Run `npx wrangler whoami` and do not print or commit
   credentials.
3. Save the current route, custom-domain, and cron read-back and the pre-change route list. A
   `triggers deploy` operation is not an atomic transaction and has no automatic rollback.

### Apply the route

Run one configured Worker environment at a time from a neutral directory, using the absolute tracked
configuration path:

```sh
repo_root="$(git rev-parse --show-toplevel)"
npx wrangler triggers deploy \
  --cwd /tmp \
  --config "$repo_root/wrangler.jsonc" \
  --env <worker-environment>
```

`<worker-environment>` is one environment key from the configuration. Do not use a generated
`.wrangler/deploy/config.json`, a relative `--config`, or the `--route` flag for this procedure:
the CLI route flag overrides the configured route list and can remove routes that were not included
in the command. The command above applies the complete route list declared for that environment,
including any declared custom domains and cron settings.

### Read back and prove the result

The command's success output is not proof. With the account identifier and token supplied from the
operator's protected environment, resolve the JSONC configuration first (the verifier consumes the
resolved JSON file), then run the repository verifier from the checkout:

```sh
route_config_dir="$(mktemp -d /tmp/dmarc-route.XXXXXX)"
route_config="$route_config_dir/wrangler.resolved.json"
node scripts/ci/resolve-config.mjs \
  --input "$repo_root/wrangler.jsonc" \
  --output "$route_config" \
  --deployment-environment production
CLOUDFLARE_ACCOUNT_ID="<account-id>" \
CLOUDFLARE_API_TOKEN="<token-from-protected-storage>" \
node scripts/ci/verify-deployed-triggers.mjs \
  --config "$route_config" \
  --deployment-environment production
```

`DEPLOYMENT_PROTECTED_CONFIG` must already be present in the protected operator environment for
`resolve-config.mjs`; the command writes resolved identifiers only to the temporary file. Remove the
temporary directory after preserving the redacted evidence.

The verifier must exit successfully and compare exact sorted sets for every environment: cron
triggers, classic routes, and custom domains. An authentication failure on the route read-back is a
failed verification, not an empty route set and not a pass. Preserve the redacted output with the
route change record; never preserve a token value.

### Rollback boundary

If the apply or read-back fails, stop and inspect the live sets before retrying. Restore the saved
complete `routes` list in the configuration and rerun the same neutral-cwd command, then rerun the
verifier. To remove a route deliberately, remove it from the complete desired list and apply that
list; do not try to roll back with `wrangler versions deploy`, because version deployment does not
change routes, custom domains, or cron triggers. CI does not repair classic-route drift on a later
push; a human must perform and verify the corrective one-off operation.
