-- Record when the processor has finished examining all children of an ingest
-- receipt payload, including triage-only and duplicate-only outcomes where no
-- report row was stored.
ALTER TABLE ingest_receipt_event
ADD COLUMN completed_at TEXT;
