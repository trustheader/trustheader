PRAGMA foreign_keys = ON;

CREATE TABLE registration_state (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  expires_at TEXT,
  lock_codes_json TEXT NOT NULL,
  nameservers_json TEXT NOT NULL,
  registrant_handle TEXT,
  delegation_signed INTEGER,
  rdap_url TEXT NOT NULL,
  changed_fields_json TEXT NOT NULL,
  PRIMARY KEY (tenant_id, domain),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE,
  CHECK (delegation_signed IN (0, 1) OR delegation_signed IS NULL)
);

CREATE INDEX registration_state_by_tenant_observed
  ON registration_state (tenant_id, observed_at DESC);
