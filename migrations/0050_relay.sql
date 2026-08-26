PRAGMA foreign_keys = ON;

CREATE TABLE relay_credential (
  tenant_id TEXT NOT NULL,
  credential_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL CHECK (length(secret_hash) = 64),
  from_domain TEXT NOT NULL,
  envelope_allowlist_json TEXT NOT NULL CHECK (json_valid(envelope_allowlist_json)),
  rate_limit_per_minute INTEGER NOT NULL CHECK (rate_limit_per_minute BETWEEN 1 AND 60),
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  rotated_from_credential_id TEXT,
  issued_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (tenant_id, credential_id),
  UNIQUE (credential_id),
  FOREIGN KEY (tenant_id, from_domain)
    REFERENCES monitored_domain (tenant_id, domain) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, rotated_from_credential_id)
    REFERENCES relay_credential (tenant_id, credential_id),
  CHECK ((state = 'active' AND revoked_at IS NULL) OR (state = 'revoked' AND revoked_at IS NOT NULL))
) WITHOUT ROWID;

CREATE INDEX relay_credential_by_tenant_domain
  ON relay_credential (tenant_id, from_domain, state);

CREATE TABLE relay_send (
  tenant_id TEXT NOT NULL,
  send_id TEXT NOT NULL,
  credential_id TEXT,
  from_domain TEXT NOT NULL,
  destination_hash TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN (
    'accepted', 'rejected-authentication', 'rejected-policy', 'rejected-rate-limit',
    'rejected-size', 'delivery-failed', 'delivered'
  )),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  PRIMARY KEY (tenant_id, send_id),
  FOREIGN KEY (credential_id)
    REFERENCES relay_credential (credential_id) ON DELETE SET NULL,
  FOREIGN KEY (tenant_id, from_domain)
    REFERENCES monitored_domain (tenant_id, domain) ON DELETE CASCADE,
  CHECK ((outcome = 'delivered' AND delivered_at IS NOT NULL) OR outcome <> 'delivered')
) WITHOUT ROWID;

CREATE INDEX relay_send_rate_window
  ON relay_send (tenant_id, credential_id, created_at);
CREATE INDEX relay_send_by_tenant_domain
  ON relay_send (tenant_id, from_domain, created_at DESC);
