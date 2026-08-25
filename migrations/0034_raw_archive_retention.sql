PRAGMA foreign_keys = ON;

-- One raw object may produce several report rows. The timestamp is copied onto
-- every surviving report lifecycle after the single R2 object is removed, so
-- reads remain truthful without deleting detail or changing dedupe identities.
ALTER TABLE report
ADD COLUMN raw_deleted_at TEXT;

CREATE INDEX report_by_raw_archive_retention
  ON report (raw_deleted_at, report_type, received_at, tenant_id, r2_key);
