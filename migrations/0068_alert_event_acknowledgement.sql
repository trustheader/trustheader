-- An acknowledgement is immutable evidence: retries return the first actor
-- and time instead of overwriting them. The composite foreign key prevents a
-- callback from acknowledging another tenant's alert.
CREATE TABLE alert_event_acknowledgement (
  tenant_id TEXT NOT NULL,
  alert_event_id INTEGER NOT NULL,
  acknowledged_at TEXT NOT NULL,
  acknowledged_by TEXT NOT NULL CHECK (length(acknowledged_by) BETWEEN 1 AND 512),
  PRIMARY KEY (tenant_id, alert_event_id),
  FOREIGN KEY (tenant_id, alert_event_id)
    REFERENCES alert_event (tenant_id, id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX alert_event_acknowledgement_by_tenant_time
  ON alert_event_acknowledgement (tenant_id, acknowledged_at DESC, alert_event_id DESC);

CREATE TRIGGER alert_event_acknowledgement_is_immutable
BEFORE UPDATE ON alert_event_acknowledgement
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'alert acknowledgement evidence is immutable');
END;
