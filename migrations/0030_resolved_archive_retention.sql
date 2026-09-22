PRAGMA foreign_keys = ON;

ALTER TABLE ingest_receipt_event
ADD COLUMN raw_deleted_at TEXT;

CREATE INDEX ingest_receipt_event_by_raw_retention
  ON ingest_receipt_event (raw_deleted_at, received_at);
