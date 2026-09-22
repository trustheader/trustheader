PRAGMA foreign_keys = ON;

CREATE TABLE dependency_state (
  tenant_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  dependency_kind TEXT NOT NULL CHECK (dependency_kind IN (
    'spf-include', 'spf-redirect', 'mta-sts-policy', 'dmarc-authorization'
  )),
  dependency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'healthy', 'hard-failure', 'transient-unreachable'
  )),
  previous_status TEXT CHECK (previous_status IN (
    'healthy', 'hard-failure', 'transient-unreachable'
  )),
  detail TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  state_changed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, policy_domain, dependency_kind, dependency),
  FOREIGN KEY (tenant_id, policy_domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX dependency_state_by_tenant_domain_status
  ON dependency_state (tenant_id, policy_domain, status, state_changed_at DESC);
