PRAGMA foreign_keys = ON;

CREATE TABLE probe_address (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (tenant_id, domain),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain) ON DELETE CASCADE,
  CHECK (expires_at > issued_at),
  CHECK (revoked_at IS NULL OR revoked_at >= issued_at)
) WITHOUT ROWID;

CREATE TABLE probe_result (
  tenant_id TEXT NOT NULL,
  result_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  received_at TEXT NOT NULL,
  verdicts_json TEXT NOT NULL CHECK (json_valid(verdicts_json)),
  explanation_json TEXT NOT NULL CHECK (json_valid(explanation_json)),
  PRIMARY KEY (tenant_id, result_id),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES probe_address (tenant_id, domain) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX probe_result_by_tenant_domain_received
  ON probe_result (tenant_id, domain, received_at DESC);
