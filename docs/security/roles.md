---
kind: reference
reader: operator
---

# Access roles

The authenticated application enforces three roles in the Worker, after validating the Cloudflare
Access JWT and before dispatching role-restricted API routes.

| Role | Access |
|---|---|
| `admin` | Every read and mutation, including assigning and removing roles |
| `operator` | Product reads and mutations except role assignment and administrator-only operations |
| `viewer` | Read-only; every non-GET API route is denied with `access-denied` |

Checking an import's status with `GET /api/v1/reports/import-status` requires an `operator` or
`admin` role. Viewers cannot use that read route.

User identities use the Access JWT `email` claim. Access service tokens use `common_name`; this is
the stable name in the service-token application JWT, whose `sub` is empty. Identity keys are
trimmed and otherwise compared exactly. A stored service-token assignment can therefore give an
automation client the `viewer` role without granting product mutations.

## Resolution order

The Worker resolves a role in this order:

1. An exact identity in the comma-separated `ACCESS_ADMIN_IDENTITIES` secret is `admin`. The Worker
   resolves `ACCESS_ADMIN_IDENTITIES_STORE` first and uses the direct Worker secret only when the
   Store binding is absent.
2. Otherwise, the tenant-scoped `identity_role` row supplies `admin`, `operator`, or `viewer`.
3. Otherwise, the identity is `viewer`.

The `/roles` page is admin-only. Its assignments are persisted in D1 and survive Worker deploys.
Removing a stored assignment returns the identity to the resolution order above. A configured admin
identity remains an admin even if a conflicting D1 row exists.

When the configured admin secret is empty, the API prevents creating the first non-admin assignment
and prevents demoting or removing the last stored admin. This closes the self-lockout path where the
first viewer assignment would otherwise end bootstrap-open with nobody able to manage roles.

## Bootstrap-open state

For upgrade safety, the application is bootstrap-open only when both conditions are true:

- `ACCESS_ADMIN_IDENTITIES` is absent or empty; and
- the current tenant has no `identity_role` rows.

In that one state every valid Access identity resolves to `admin`, matching the pre-role behavior.
The Roles and Diagnostics pages show a prominent warning. Adding any role row closes bootstrap-open;
unlisted identities then become viewers even while the admin secret is absent.

Cloudflare Workers deployments keep this bootstrap-open behaviour when `ACCESS_ADMIN_IDENTITIES` is
absent. The self-hosted Docker Compose flavour refuses to start without at least one non-empty
identity in `ACCESS_ADMIN_IDENTITIES` unless `ALLOW_OPEN_BOOTSTRAP=true` (or `1`) is set, in which
case startup logs a warning; see [Docker Compose](../operators/compose.md).

New self-hosted environments require `just bootstrap` to receive a private mode-`0600`
administrator-source file. Bootstrap deploys its nonempty configured-admin list to the app Worker by
an ephemeral secrets file, then removes only that generated file. After the remaining Access secrets
and policy are ready, authenticate as a configured administrator and grant human and automation roles
through `/api/v1/roles`; never insert an `identity_role` row directly. The production release retains
its protected configuration rule of exactly two distinct configured identities: the owner Access JWT
`email` identity and the deployed-person service token's `common_name`. Omitting the service-token
identity makes its non-GET checks fail closed.

Do not commit identity values or put this secret value in `wrangler.jsonc`, a command argument, or
an operation log. A configured Store binding is authoritative: an unreadable or blank value fails
closed and never falls back to the direct compatibility secret. The historical production direct role
insert is retired; role assignment now goes through the authenticated product route.

## Failure behavior

Missing role resolution never grants mutation access. A JWT without a usable `email` or
`common_name`, an unavailable role store, or an unannotated identity fails closed. Role changes are
ordinary authenticated API mutations and flow through the append-only audit recorder.
