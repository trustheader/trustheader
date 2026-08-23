PRAGMA foreign_keys = ON;

CREATE TABLE pre_resolution_ingest_archive (
  r2_key TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  resolution_outcome TEXT NOT NULL CHECK (
    resolution_outcome IN ('unknown', 'inactive', 'removed', 'ambiguous')
  ),
  first_observed_at TEXT NOT NULL,
  raw_deleted_at TEXT
);

CREATE INDEX pre_resolution_ingest_archive_by_raw_retention
  ON pre_resolution_ingest_archive (raw_deleted_at, received_at);

CREATE INDEX pre_resolution_ingest_archive_by_lifecycle_retention
  ON pre_resolution_ingest_archive (received_at);

ALTER TABLE ingest_receipt_event
ADD COLUMN diagnostics_provenance_category TEXT NOT NULL DEFAULT 'unavailable'
CHECK (
  diagnostics_provenance_category IN (
    'campaign-operator',
    'structurally-invalid-non-report',
    'standards-shaped-parser-routing-gap',
    'unavailable'
  )
);

ALTER TABLE ingest_triage
ADD COLUMN reconciliation_screened_at TEXT;

ALTER TABLE ingest_triage
ADD COLUMN reconciliation_target_type TEXT
CHECK (
  reconciliation_target_type IS NULL
  OR reconciliation_target_type IN ('dmarc-failure', 'tlsrpt')
);

CREATE INDEX ingest_triage_by_reconciliation_screen
  ON ingest_triage (reconciliation_screened_at, tenant_id, id);
