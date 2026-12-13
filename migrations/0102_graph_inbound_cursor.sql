-- One encrypted Inbox checkpoint per consent scope. No mailbox or item identifiers.
CREATE TABLE graph_inbound_cursor (
  tenant_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  scope_hash TEXT NOT NULL,
  checkpoint TEXT,
  reset_required INTEGER NOT NULL DEFAULT 0 CHECK (reset_required IN (0,1)),
  retry_at INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  PRIMARY KEY (tenant_id, channel_id, scope_hash),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES inbound_channel_v2 (tenant_id, channel_id)
    ON DELETE CASCADE
) WITHOUT ROWID;
