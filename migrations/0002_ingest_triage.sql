PRAGMA foreign_keys = ON;

CREATE TABLE ingest_triage (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  report_type_hint TEXT NOT NULL,
  detected_report_type TEXT,
  requested_report_type TEXT,
  attachment_index INTEGER NOT NULL,
  attachment_filename TEXT,
  attachment_content_type TEXT,
  envelope_from TEXT NOT NULL,
  envelope_to TEXT NOT NULL,
  message_id TEXT,
  received_at TEXT NOT NULL,
  raw_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  error_code TEXT NOT NULL,
  error_detail TEXT NOT NULL,
  attempt_count INTEGER NOT NULL,
  reprocess_status TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  UNIQUE (tenant_id, r2_key, kind, attachment_index),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE INDEX ingest_triage_by_tenant_status_seen
  ON ingest_triage (tenant_id, reprocess_status, last_seen_at DESC);

CREATE INDEX ingest_triage_by_tenant_kind
  ON ingest_triage (tenant_id, kind);
