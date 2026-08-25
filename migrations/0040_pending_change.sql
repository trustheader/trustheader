PRAGMA foreign_keys = ON;

CREATE TABLE pending_change (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  record_key TEXT NOT NULL,
  record_kind TEXT NOT NULL,
  record_name TEXT NOT NULL,
  record_type TEXT NOT NULL,
  current_values_json TEXT NOT NULL CHECK (json_valid(current_values_json)),
  proposed_values_json TEXT NOT NULL CHECK (json_valid(proposed_values_json)),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  state TEXT NOT NULL CHECK (state IN (
    'pending', 'approved', 'applying', 'verified', 'declined', 'expired', 'failed'
  )),
  detected_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  decided_by TEXT,
  applied_at TEXT,
  verified_at TEXT,
  failure_detail TEXT,
  workflow_id TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, policy_domain)
    REFERENCES monitored_domain (tenant_id, domain) ON DELETE CASCADE,
  CHECK (length(id) BETWEEN 1 AND 64),
  CHECK (length(record_key) BETWEEN 1 AND 512),
  CHECK (length(record_kind) BETWEEN 1 AND 128),
  CHECK (length(record_name) BETWEEN 1 AND 253),
  CHECK (length(record_type) BETWEEN 1 AND 16),
  CHECK (expires_at > detected_at),
  CHECK ((decided_at IS NULL) = (decided_by IS NULL)),
  CHECK (json_type(current_values_json) = 'array'),
  CHECK (json_type(proposed_values_json) = 'array'),
  CHECK (json_type(evidence_json) = 'object')
);

CREATE UNIQUE INDEX pending_change_one_active_record
  ON pending_change (tenant_id, policy_domain, record_key)
  WHERE state IN ('pending', 'approved', 'applying');

CREATE INDEX pending_change_by_tenant_state_detected
  ON pending_change (tenant_id, state, detected_at DESC, id DESC);

CREATE INDEX pending_change_expiry
  ON pending_change (state, expires_at, id);

CREATE TABLE pending_change_transition (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  change_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL CHECK (to_state IN (
    'pending', 'approved', 'applying', 'verified', 'declined', 'expired', 'failed'
  )),
  actor TEXT NOT NULL,
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
  occurred_at TEXT NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, change_id)
    REFERENCES pending_change (tenant_id, id) ON DELETE CASCADE,
  CHECK (from_state IS NULL OR from_state IN (
    'pending', 'approved', 'applying', 'verified', 'declined', 'expired', 'failed'
  )),
  CHECK (length(actor) BETWEEN 1 AND 512),
  CHECK (json_type(detail_json) = 'object')
);

CREATE INDEX pending_change_transition_by_change
  ON pending_change_transition (tenant_id, change_id, id);
