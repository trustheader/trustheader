# Database migrations

`0001_initial.sql` is the complete baseline schema. Migration numbers are immutable and strictly
increasing; never edit an applied migration. Add a new numbered migration for every later schema
change.

The baseline is intentionally safe to reapply locally: table and index creation use `IF NOT EXISTS`,
and the bootstrap insert uses `ON CONFLICT (tenant_id) DO NOTHING`. Production migration history still
remains the source of truth for whether a migration has been applied.

## Applying a migration

After the database binding is provisioned, apply pending migrations locally with:

```sh
npx wrangler d1 migrations apply DB --local --env processor
```

The deployment owner applies the same pending migration to the provisioned database with the remote
mode. Do not run a remote migration as part of local development or a test.

## Forward repair and compensating rollback

The normal recovery route is a forward repair: add a new migration containing only the corrective,
additive schema change. This preserves accepted reports and the raw archive remains available for a
derived-store replay if a table must be rebuilt.

`0001_initial.sql` has one concrete compensating path for an empty or pre-production database. Add a
new migration, never edit `0001_initial.sql`, which drops these tables in this exact order:

```sql
DROP TABLE alert_event;
DROP TABLE alert_rule;
DROP TABLE mta_sts_policy;
DROP TABLE assessment_finding;
DROP TABLE assessment_run;
DROP TABLE source_label;
DROP TABLE source;
DROP TABLE tlsrpt_failure;
DROP TABLE tlsrpt_policy;
DROP TABLE dmarc_override;
DROP TABLE dmarc_auth_spf;
DROP TABLE dmarc_auth_dkim;
DROP TABLE dmarc_row;
DROP TABLE report;
DROP TABLE monitored_domain;
DROP TABLE tenant;
```

That compensation is destructive and therefore only valid when the target contains no retained
detail rows. For a populated database, take and verify a backup, then use a forward repair or restore
the verified backup before replaying the archive; do not drop the initial schema in place.
