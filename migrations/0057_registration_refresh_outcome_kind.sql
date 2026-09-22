PRAGMA foreign_keys = OFF;

CREATE TABLE registration_refresh_outcome_rebuilt (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('no-rdap-service', 'unavailable', 'skipped')),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, domain),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
);

INSERT INTO registration_refresh_outcome_rebuilt (tenant_id, domain, outcome, recorded_at)
SELECT tenant_id, domain, outcome, recorded_at
FROM registration_refresh_outcome;

DROP TABLE registration_refresh_outcome;
ALTER TABLE registration_refresh_outcome_rebuilt RENAME TO registration_refresh_outcome;

CREATE INDEX registration_refresh_outcome_by_tenant_recorded
  ON registration_refresh_outcome (tenant_id, recorded_at DESC);

PRAGMA foreign_keys = ON;
