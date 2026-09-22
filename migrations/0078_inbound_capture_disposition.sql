PRAGMA foreign_keys = ON;

-- An activation is the retention parent for its count-only disposal proof.
-- The unique parent key makes the child FK tenant-inclusive, so a window ID
-- cannot be associated with a different tenant even if an internal caller
-- supplies mismatched values.
CREATE UNIQUE INDEX inbound_capture_window_tenant_id
  ON inbound_capture_window (tenant_id, id);

CREATE TABLE inbound_capture_disposition (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  capture_window_id INTEGER NOT NULL,
  disposed_at TEXT NOT NULL,
  before_count INTEGER NOT NULL CHECK (before_count >= 0),
  deleted_count INTEGER NOT NULL CHECK (deleted_count >= 0),
  -- -1 is an in-transaction sentinel only. The disposal batch's final update
  -- sets zero or fails its constraint, which rolls the complete batch back.
  after_count INTEGER NOT NULL CHECK (after_count IN (-1, 0)),
  UNIQUE (tenant_id, capture_window_id),
  FOREIGN KEY (tenant_id, capture_window_id)
    REFERENCES inbound_capture_window (tenant_id, id) ON DELETE CASCADE,
  CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', disposed_at) = disposed_at, 0))
);

-- Bounds the cap probe, count and exact-cohort deletion to one tenant/window.
CREATE INDEX inbound_capture_disposition_cohort
  ON inbound_capture (tenant_id, expires_at, captured_at, id);
