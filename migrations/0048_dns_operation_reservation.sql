PRAGMA foreign_keys = ON;

-- A reservation is written before an external DNS mutation.  Its fingerprint and
-- first_attempt_at are immutable so retries cannot change the approved request.
CREATE TABLE dns_operation (
  tenant_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  canonical_fingerprint TEXT NOT NULL,
  name TEXT NOT NULL,
  record_type TEXT NOT NULL,
  expected_current_json TEXT NOT NULL CHECK (json_valid(expected_current_json)),
  proposed_json TEXT NOT NULL CHECK (json_valid(proposed_json)),
  first_attempt_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'published', 'read-back-ok', 'failed', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  PRIMARY KEY (tenant_id, operation_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (json_type(expected_current_json) = 'array'),
  CHECK (json_type(proposed_json) = 'array')
) WITHOUT ROWID;

CREATE UNIQUE INDEX dns_operation_active_fingerprint
  ON dns_operation (tenant_id, canonical_fingerprint)
  WHERE state IN ('reserved', 'published');

CREATE TABLE dns_operation_ledger (
  tenant_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  name TEXT NOT NULL,
  record_type TEXT NOT NULL,
  expected_current_json TEXT NOT NULL CHECK (json_valid(expected_current_json)),
  proposed_json TEXT NOT NULL CHECK (json_valid(proposed_json)),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, operation_id),
  FOREIGN KEY (tenant_id, operation_id)
    REFERENCES dns_operation (tenant_id, operation_id) ON DELETE RESTRICT
) WITHOUT ROWID;

CREATE TABLE dns_operation_denial (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  operation_id TEXT,
  reason TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE INDEX dns_operation_denial_by_tenant_time
  ON dns_operation_denial (tenant_id, occurred_at DESC, id DESC);
