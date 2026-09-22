PRAGMA foreign_keys = ON;

CREATE TABLE subdomain_observation (
  tenant_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  subdomain TEXT NOT NULL,
  provenance TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  last_observed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, policy_domain, subdomain, provenance),
  FOREIGN KEY (tenant_id, policy_domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE,
  CHECK (provenance IN ('report', 'certificate-transparency'))
);

CREATE INDEX subdomain_observation_by_tenant_policy_last_observed
  ON subdomain_observation (tenant_id, policy_domain, last_observed_at DESC);
