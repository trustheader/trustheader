---
kind: guide
reader: operator
---

# Activate chat operations

You can enable Slack and Teams separately. The public callback routes exist even
when credentials are absent. Keep unused integrations unconfigured.

## Prepare the Workers

1. Apply the D1 migrations including `0053_chat_identity.sql`. Bind the same database
   as `DB` on the public and application Workers.
2. On the public Worker, bind `CHAT_THREAD_STATE` to the SQLite Durable Object class
   `ChatThreadState` and include its SQLite class migration. Bind `CHAT_PRODUCT` to
   the application Worker's `ChatProductEntrypoint` with `props.tenantId` matching
   the public Worker's `DEFAULT_TENANT_ID`. The application needs
   `PENDING_CHANGES_WORKFLOW` for pending change execution.
3. Route the callback paths below to the public Worker over HTTPS without a query
   string or an Access login challenge. Keep the dashboard behind Access. Preserve
   the original request bytes and authentication headers.
4. Provision secrets through Secrets Store bindings on the public Worker. Keep secret
   values and identity mappings out of source control. Release binding changes
   through your deployment workflow.

## Configure Slack

Set the slash command request URL and the interactivity request URL to
`/integrations/slack` on your public origin. Bind the app signing secret as
`SLACK_SIGNING_SECRET_STORE`. Use one installation per deployment. Slack sends
`application/x-www-form-urlencoded` data. Register `/posture` first. Add
`/acknowledge`, `/approve` and `/decline` only if you need mutations.

## Configure Teams

Set the bot messaging endpoint to `/integrations/teams` on your public origin.
Enable the bot's Teams channel. Set both `TEAMS_APP_ID` and `TEAMS_JWT_AUDIENCE` to the
same bot application ID. Bind its client secret as `TEAMS_BOT_CLIENT_SECRET_STORE`.
The Worker needs outbound access to Bot Connector metadata and keys, the Microsoft
identity token endpoint and the authenticated activity service URL for replies.
Teams sends JSON Activities with a bearer token.

## Map a user

Create an active `chat_identity` row through your private D1 administration process.
Use your deployment's `tenant_id`, the user's existing `access_email`, the mapping
actor in `mapped_by` and UTC creation and update timestamps. Set `state` to `active`.
The external identity can belong to only one tenant.

| Platform | installation_id | user_id |
| --- | --- | --- |
| `slack` | Workspace team ID | Slack user ID |
| `teams` | Activity tenant ID, a colon and the bot application ID | `from.aadObjectId` or, when absent, `from.id` |

Check the mapped email's role before testing. Account for `ACCESS_ADMIN_IDENTITIES_STORE`
if you use configured administrators. Start with a viewer.

## Verify and disable

1. Send an unsigned POST with the correct content type and an empty form or JSON
   object. Expect rejection with HTTP 401. HTTP 503 can indicate a missing database,
   thread or product binding. A login page means the platform cannot reach the callback.
2. From the mapped account, send `/posture <monitored-domain>` in Slack or
   `posture <monitored-domain>` in a private Teams conversation. Compare the
   ephemeral Slack result or Teams bot reply with the dashboard. Check the attempt
   and result in the [audit log](audit-log.md) for the callback path.
3. Confirm an unmapped account is denied. In a test installation, check that a viewer
   cannot acknowledge a test alert and that replaying the same signed delivery
   cannot repeat a mutation. Inspect tenant-resolved failures in `chat_security_event`.
   A Teams 502 can mean the reply failed after the action succeeded. Check the
   recorded result before sending another command.
4. To withdraw access, set the mapping to `revoked` and update its timestamp.
   Confirm the previous account is denied. To disable the integration, remove the
   platform callback registration and its secret binding, then revoke the secret.
