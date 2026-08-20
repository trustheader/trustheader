# Secrets Store migration (attended)

This runbook moves the app Worker's runtime secrets into Cloudflare Secrets
Store without putting a value in the repository, a configuration file, a
shell argument, terminal history or CI log. It is an attended production
operation: do not use it for local development and do not create placeholders
in the account.

## Current inventory

The app Worker currently has four direct `secret_text` bindings. All four
belong in a Secrets Store with the `workers` scope:

| Existing logical binding | Store secret name       | Worker |
| ------------------------ | ----------------------- | ------ |
| `ACCESS_TEAM_DOMAIN`     | `ACCESS_TEAM_DOMAIN`    | App    |
| `ACCESS_POLICY_AUD`      | `ACCESS_POLICY_AUD`     | App    |
| `REPORT_AUTH_DNS_TOKEN`  | `REPORT_AUTH_DNS_TOKEN` | App    |
| `REPORT_AUTH_ZONE_ID`    | `REPORT_AUTH_ZONE_ID`   | App    |

The tracked deployment configuration declares names and binding types only; it
does not contain secret values. The committed local template has placeholders
only and must stay untracked when populated for a real installation.

## Required implementation before the attended change

A Secrets Store binding is not a string. Worker code reads it asynchronously
with `await env.BINDING.get()`. The app's current direct-secret consumers and
generated binding types must therefore be changed and tested before the
binding is deployed. Keep the logical names in the table above so the code,
configuration and removal verification refer to the same four secrets.

The app Worker configuration must receive the following four
`secrets_store_secrets` entries, with the selected store identifier substituted
only in the attended configuration assembly:

```jsonc
{
  "secrets_store_secrets": [
    {
      "binding": "ACCESS_TEAM_DOMAIN",
      "store_id": "<selected-store-id>",
      "secret_name": "ACCESS_TEAM_DOMAIN",
    },
    {
      "binding": "ACCESS_POLICY_AUD",
      "store_id": "<selected-store-id>",
      "secret_name": "ACCESS_POLICY_AUD",
    },
    {
      "binding": "REPORT_AUTH_DNS_TOKEN",
      "store_id": "<selected-store-id>",
      "secret_name": "REPORT_AUTH_DNS_TOKEN",
    },
    {
      "binding": "REPORT_AUTH_ZONE_ID",
      "store_id": "<selected-store-id>",
      "secret_name": "REPORT_AUTH_ZONE_ID",
    },
  ],
}
```

Do not apply that configuration until the code change is ready. A direct
`secret_text` binding is a string; replacing it with a Store binding before
the async read is implemented breaks the app.

## Attended commands

Run these only from a terminal that can prompt privately for each original
value. Replace `<selected-store-id>` from the first command's output locally;
do not paste it into this document, a tracker item or chat. Omit `--value` so
Wrangler prompts instead of recording a value in shell history.

```sh
npx wrangler secrets-store store list --remote

npx wrangler secrets-store secret create <selected-store-id> --name ACCESS_TEAM_DOMAIN --scopes workers --remote
npx wrangler secrets-store secret create <selected-store-id> --name ACCESS_POLICY_AUD --scopes workers --remote
npx wrangler secrets-store secret create <selected-store-id> --name REPORT_AUTH_DNS_TOKEN --scopes workers --remote
npx wrangler secrets-store secret create <selected-store-id> --name REPORT_AUTH_ZONE_ID --scopes workers --remote
```

The installed Wrangler release labels Secrets Store commands as open beta and
uses `secret create`; current Cloudflare documentation may call the equivalent
operation `secret put`. Use `npx wrangler secrets-store secret create --help`
immediately before the attended change and follow the installed command's
prompt. Never run `secret get` as a migration check.

Before a CI deployment can create or attach a Store binding, its API token
needs **Account → Secrets Store → Edit**. **Read is insufficient**: binding a
Store secret to a Worker is an Edit operation and otherwise fails during the
deployment. Granting that scope is an account-credential change and needs its
own attended authorization.

When gradual deployments are enabled, do not use `wrangler secret put` for
any remaining direct Worker secret: it creates and immediately deploys a
Worker version. Use the versioned command instead:

```sh
npx wrangler versions secret put <secret-name> --name dmarc-reporties-app
```

The four secrets above are Store secrets, so their value entry uses the Store
command, not the versioned direct-secret command.

## Verification and removal

1. Deploy the reviewed code and the four Store bindings using the selected
   release procedure; with gradual deployments, create a version first and
   promote it only after the app's authenticated route succeeds.
2. Confirm metadata only, never a value:

   ```sh
   npx wrangler secret list --config wrangler.jsonc --name dmarc-reporties-app --format json
   npx wrangler secrets-store secret list <selected-store-id> --remote
   ```

3. After the app's authenticated and reporting-authorization flows have been
   observed through the new binding, create a version that removes each old
   direct Worker secret. The versioned form does not change live traffic:

   ```sh
   printf '%s\n' '{"ACCESS_TEAM_DOMAIN":null,"ACCESS_POLICY_AUD":null,"REPORT_AUTH_DNS_TOKEN":null,"REPORT_AUTH_ZONE_ID":null}' \
     | npx wrangler versions secret bulk --name dmarc-reporties-app
   ```

   Record the resulting version identifier, test that version through the
   attended release procedure, and only then promote it with `npx wrangler
versions deploy --name dmarc-reporties-app --version-id
<tested-version-id>`. Wrangler 4.97.0 or later is required for JSON `null`
   deletion through the bulk command. Do not use the immediate `wrangler
secret delete` path once gradual deployments are in use.

Do not interpret a successful deploy as proof that a secret was readable.
Keep the direct bindings until the relevant authenticated and authorization
paths have succeeded, then record metadata-only evidence of their removal.

## Sources

- [Secrets Store Workers integration](https://developers.cloudflare.com/secrets-store/integrations/workers/)
- [Secrets Store access control](https://developers.cloudflare.com/secrets-store/access-control/)
- [Workers secrets and gradual deployments](https://developers.cloudflare.com/workers/configuration/secrets/)
