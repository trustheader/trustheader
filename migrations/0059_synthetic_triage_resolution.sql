PRAGMA foreign_keys = ON;

CREATE TABLE synthetic_triage_resolution (
  tenant_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason = 'deployed-browser-synthetic-control'),
  resolved_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, r2_key),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE
);
