ALTER TABLE assessment_run ADD COLUMN kind TEXT;
ALTER TABLE assessment_run ADD COLUMN outcome TEXT;
ALTER TABLE assessment_run ADD COLUMN error_code TEXT;
ALTER TABLE alert_event ADD COLUMN event_key TEXT;

CREATE INDEX IF NOT EXISTS alert_event_by_tenant_key_created_at
  ON alert_event (tenant_id, event_key, created_at DESC);

CREATE TABLE IF NOT EXISTS coordinator_failure (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  error_code TEXT NOT NULL,
  retry_count INTEGER NOT NULL,
  cursor TEXT,
  occurred_at TEXT NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE INDEX IF NOT EXISTS coordinator_failure_by_tenant_kind_occurred_at
  ON coordinator_failure (tenant_id, kind, occurred_at DESC);
