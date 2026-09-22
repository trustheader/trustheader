PRAGMA foreign_keys = ON;

CREATE TABLE lockdown_state (
  tenant_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'locked', 'record-drift', 'sending-observed', 'unverified'
  )),
  previous_status TEXT CHECK (previous_status IN (
    'locked', 'record-drift', 'sending-observed', 'unverified'
  )),
  checked_at TEXT NOT NULL,
  state_changed_at TEXT NOT NULL,
  observed_message_count INTEGER CHECK (
    observed_message_count IS NULL OR observed_message_count >= 0
  ),
  records_json TEXT NOT NULL CHECK (json_valid(records_json)),
  PRIMARY KEY (tenant_id, policy_domain),
  FOREIGN KEY (tenant_id, policy_domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX lockdown_state_by_tenant_status
  ON lockdown_state (tenant_id, status, state_changed_at DESC);
