PRAGMA foreign_keys = ON;

-- Additive, intentionally no backfill from the tenant singleton: it cannot
-- reconstruct multiple independent channel histories.
CREATE TABLE inbound_channel_assessability (
  tenant_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('assessable', 'not-assessable', 'unavailable')),
  assessed_at TEXT NOT NULL,
  reason TEXT,
  PRIMARY KEY (tenant_id, channel_id),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES inbound_channel_v2 (tenant_id, channel_id) ON DELETE CASCADE
) WITHOUT ROWID;

ALTER TABLE inbound_evidence ADD COLUMN quality_status TEXT
  CHECK (quality_status IS NULL OR quality_status IN ('assessable', 'not-assessable', 'unavailable'));
ALTER TABLE inbound_evidence ADD COLUMN quality_reason TEXT;
ALTER TABLE inbound_signal ADD COLUMN receiving_channel_id TEXT
  CHECK (receiving_channel_id IS NULL OR (length(receiving_channel_id) = 32 AND receiving_channel_id NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE inbound_signal ADD COLUMN quality_status TEXT
  CHECK (quality_status IS NULL OR quality_status IN ('assessable', 'not-assessable', 'unavailable'));

-- SQLite cannot add a composite FK to an existing table without rebuilding it.
-- Mirror the evidence channel guard from 0080 for signal inserts and updates.
CREATE TRIGGER inbound_signal_receiving_channel_requires_owned_channel_insert
BEFORE INSERT ON inbound_signal
FOR EACH ROW
WHEN NEW.receiving_channel_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM inbound_channel_v2 WHERE tenant_id = NEW.tenant_id AND channel_id = NEW.receiving_channel_id
)
BEGIN
  SELECT RAISE(ABORT, 'inbound signal receiving channel must belong to tenant');
END;

CREATE TRIGGER inbound_signal_receiving_channel_requires_owned_channel_update
BEFORE UPDATE OF tenant_id, receiving_channel_id ON inbound_signal
FOR EACH ROW
WHEN NEW.receiving_channel_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM inbound_channel_v2 WHERE tenant_id = NEW.tenant_id AND channel_id = NEW.receiving_channel_id
)
BEGIN
  SELECT RAISE(ABORT, 'inbound signal receiving channel must belong to tenant');
END;
