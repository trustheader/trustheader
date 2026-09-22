-- Stored activation is operational audit data; capture results keep their existing schema.
PRAGMA foreign_keys = ON;

CREATE TABLE inbound_capture_window (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  retired_at TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (length(opened_by) BETWEEN 1 AND 512),
  CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', opened_at) = opened_at, 0)),
  CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) = expires_at, 0)),
  CHECK (retired_at IS NULL OR
    coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', retired_at) = retired_at, 0)),
  CHECK (retired_at IS NULL OR retired_at >= expires_at),
  CHECK (expires_at > opened_at),
  CHECK (expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', opened_at, '+1 hour'))
);

CREATE UNIQUE INDEX inbound_capture_window_one_unretired
  ON inbound_capture_window (tenant_id) WHERE retired_at IS NULL;
CREATE INDEX inbound_capture_window_active_lookup
  ON inbound_capture_window (tenant_id, opened_at, expires_at) WHERE retired_at IS NULL;
CREATE INDEX inbound_capture_window_audit_retention
  ON inbound_capture_window (opened_at, id);

CREATE TRIGGER inbound_capture_window_immutable
BEFORE UPDATE ON inbound_capture_window
FOR EACH ROW
WHEN OLD.retired_at IS NOT NULL
  OR NEW.id <> OLD.id
  OR NEW.tenant_id <> OLD.tenant_id
  OR NEW.opened_at <> OLD.opened_at
  OR NEW.expires_at <> OLD.expires_at
  OR NEW.opened_by <> OLD.opened_by
  OR NEW.retired_at IS NULL
  OR NEW.retired_at < OLD.expires_at
  OR OLD.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
BEGIN
  SELECT RAISE(ABORT, 'inbound_capture_window_immutable');
END;
