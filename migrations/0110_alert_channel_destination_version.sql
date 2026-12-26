-- Track destination rotations on alert_channel so an in-flight attempt started
-- against a previous destination can still be stored in alert_delivery_attempt
-- without refreshing or overwriting the replacement destination's summary.
ALTER TABLE alert_channel ADD COLUMN destination_version INTEGER NOT NULL DEFAULT 1
  CHECK (destination_version >= 1);
ALTER TABLE alert_channel ADD COLUMN target_updated_at TEXT;
