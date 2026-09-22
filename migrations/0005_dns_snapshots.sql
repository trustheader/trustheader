CREATE TABLE IF NOT EXISTS domain_dns_snapshot (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  domain TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('onboarding', 'scheduled', 'on-demand')),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS domain_dns_snapshot_record (
  tenant_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  record_kind TEXT NOT NULL,
  lookup_name TEXT NOT NULL,
  record_type TEXT NOT NULL,
  selector_key TEXT NOT NULL,
  answer_index INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('present', 'absent', 'unresolved')),
  value TEXT,
  preference INTEGER,
  error_code TEXT,
  PRIMARY KEY (
    tenant_id, snapshot_id, record_kind, lookup_name,
    record_type, selector_key, answer_index
  ),
  FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES domain_dns_snapshot (tenant_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS domain_dns_snapshot_by_tenant_domain_observed_at
  ON domain_dns_snapshot (tenant_id, domain, observed_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS domain_dns_snapshot_record_by_tenant_snapshot
  ON domain_dns_snapshot_record (tenant_id, snapshot_id, answer_index);
