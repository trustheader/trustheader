CREATE TABLE IF NOT EXISTS dns_authorization_cleanup (
  tenant_id TEXT NOT NULL,
  record_name TEXT NOT NULL,
  record_value TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  reporting_domain TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'retrying', 'completed', 'retained')),
  attempt_count INTEGER NOT NULL,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY (tenant_id, record_name, record_value),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE INDEX IF NOT EXISTS dns_authorization_cleanup_by_status_next_attempt
  ON dns_authorization_cleanup (tenant_id, status, next_attempt_at);
