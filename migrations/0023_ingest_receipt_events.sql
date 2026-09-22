PRAGMA foreign_keys = ON;

CREATE TABLE ingest_receipt_event (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  reporter_domain TEXT NOT NULL,
  received_at TEXT NOT NULL,
  parsed_at TEXT,
  external_dependency_failed_at TEXT,
  external_dependency TEXT,
  dead_lettered_at TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  UNIQUE (tenant_id, r2_key)
);

CREATE INDEX ingest_receipt_event_by_tenant_received
  ON ingest_receipt_event (tenant_id, received_at DESC);

CREATE INDEX ingest_receipt_event_by_tenant_reporter_received
  ON ingest_receipt_event (tenant_id, reporter_domain, received_at DESC);
