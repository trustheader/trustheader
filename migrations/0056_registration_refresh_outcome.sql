PRAGMA foreign_keys = ON;

CREATE TABLE registration_refresh_outcome (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('unavailable', 'skipped')),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, domain),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
);

CREATE INDEX registration_refresh_outcome_by_tenant_recorded
  ON registration_refresh_outcome (tenant_id, recorded_at DESC);
