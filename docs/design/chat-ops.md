---
kind: design
reader: contributor
design_status: built
---

# Interactive chat operations

This page records a design. For how it works today, see
[Activate chat operations](../operators/chat-ops.md).

Slack and Teams send signed requests to the public Worker. The authenticated application
exposes four operations through the private `ChatProductEntrypoint` service binding.
See [Activate chat operations](../operators/chat-ops.md) for setup and verification.

## Trust boundaries

The public Worker accepts HTTPS POST requests without a query string. It bounds each
body to 64 KiB and checks the platform credentials before interpreting an operation.

- Slack signs the original form bytes with the installation signing secret. The Worker
  checks the versioned signature and rejects timestamps more than five minutes away.
- Teams sends a Bot Connector bearer token and a JSON Activity. The Worker verifies the
  signature, issuer, audience, lifetime and Teams endorsement. The Activity must name
  the Teams channel and match the signed service URL.

An active identity mapping links the verified installation and user to an Access email.
The Worker checks the deployment tenant and resolves the current role. A viewer can
query posture. An operator or admin can also acknowledge an alert or approve or decline
a pending change. The application checks ownership and applies the usual pending change
rules. A callback cannot assign roles or submit a new record change.

## Replay and audit

The SQLite `ChatThreadState` Durable Object reserves replay keys before execution.
The thread name hashes the tenant, platform, installation, conversation and thread.
A repeated delivery can return a prior outcome without executing the operation again.
A new command may carry a fresh key, so check the product state before retrying a mutation.

The Worker records authorised attempts and results in `audit_event`. Tenant-resolved
rejections and replays use `chat_security_event` with a 30-day expiry. A request rejected
before tenant resolution cannot be attributed to your tenant.

## Replies

Slack gets a bounded ephemeral result in the HTTP response. The Worker ignores Slack
response URLs. Teams receives a bot reply in the conversation through the verified
service URL. The public Worker obtains a bot access token for this request. Anyone who
can read the conversation may see the result. Use a private conversation for sensitive
posture data. A failed reply can follow a successful product operation.
