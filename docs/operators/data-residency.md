---
kind: explanation
reader: operator
---

# Data residency

This page says what the `eu` storage jurisdiction does and does not pin. Read it before you create
storage for a [self-hosted instance](self-hosting.md), because a jurisdiction is chosen only at
creation.

Data residency is an operator deployment decision, not a product feature. A
jurisdiction is a **storage-layer** boundary: it controls where the selected
storage primitive persists and runs its data. It does not on its own restrict
where a Worker is invoked, where a user connects from, or every service used by
this application.

For a fresh EU-pinned installation, add `--jurisdiction eu` to the [bootstrap
command](self-hosting.md#bootstrap-in-one-command). Bootstrap creates or reuses the D1 database and all three R2 buckets
with that jurisdiction, and refuses to reuse a resource outside it. The choice
must be made before any production data is written. If resources are being
created manually instead, use:

```sh
npx wrangler d1 create <d1-database-name> --jurisdiction=eu
npx wrangler r2 bucket create <archive-bucket-name> --jurisdiction=eu
npx wrangler r2 bucket create <reference-data-bucket-name> --jurisdiction=eu
npx wrangler r2 bucket create <hosted-assets-bucket-name> --jurisdiction=eu
```

Every Worker R2 binding for a jurisdictional bucket must also name that
jurisdiction, for example:

```jsonc
{ "binding": "ARCHIVE", "bucket_name": "<archive-bucket-name>", "jurisdiction": "eu" }
```

Do the same for `REFERENCE_DATA` wherever it is bound. The R2 binding is part
of access correctness, not merely a documentation annotation. Keep the
resource names and IDs private as elsewhere in this guide.

D1 and R2 jurisdictions are selected only at creation and cannot be added or
changed later. The supported `eu` jurisdiction keeps the D1 database and R2
objects stored and processed within the European Union. Existing resources are
not retrofittable: create replacement EU resources, plan a migration and
cutover, and retain the old resources until recovery evidence permits their
removal. A location hint is not an equivalent substitute; it is placement
advice rather than a jurisdictional guarantee.

Durable Objects have the same create-time principle but a different mechanism:
the Worker must obtain every new coordinator ID from an EU subnamespace before
its first use, such as `env.TENANT_COORDINATOR.jurisdiction("eu").idFromName(<tenant-key>)`.
An existing object made through the ordinary namespace is a distinct ID and
does not become EU-pinned later. The current application obtains the tenant
coordinator with `getByName`, so an operator cannot make the present release's
Durable Object storage jurisdiction-pinned through a Wrangler command or
dashboard action alone. Do not claim a fully jurisdiction-pinned instance
until a release implements that EU namespace path and an explicit migration
for existing coordinator state.

Workers KV is deliberately not part of this guarantee. Its jurisdiction
feature is currently private beta, permits Workers to access the namespace
globally, and permits cache copies outside the selected jurisdiction. This
application uses `CACHE` as a cache only; do not put a durable system of record
or a residency claim on it.

Likewise, this guide makes no whole-application compute-placement promise.
Workers can access jurisdictional D1 and Durable Objects globally, and the
bootstrap's EU option does not set compute placement. Regional Services is a
separate HTTPS-traffic configuration; evaluate it with the provider's current
compatibility and coverage documentation before treating it as applicable to
every application path.

Primary references: [D1 data location](https://developers.cloudflare.com/d1/configuration/data-location/),
[R2 data location](https://developers.cloudflare.com/r2/reference/data-location/),
[Durable Objects data location](https://developers.cloudflare.com/durable-objects/reference/data-location/),
[Workers KV data location](https://developers.cloudflare.com/kv/reference/data-location/),
and [Regional Services](https://developers.cloudflare.com/data-localization/regional-services/).
