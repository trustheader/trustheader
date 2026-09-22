CREATE TABLE IF NOT EXISTS dmarc_failure_report (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  feedback_type TEXT NOT NULL,
  auth_failure TEXT NOT NULL,
  identity_alignment TEXT,
  delivery_result TEXT,
  reported_domain TEXT,
  source_ip TEXT,
  arrival_date TEXT,
  original_envelope_id TEXT,
  original_mail_from_domain TEXT,
  original_rcpt_to_domain TEXT,
  dkim_domain TEXT,
  dkim_selector TEXT,
  dkim_identity_domain TEXT,
  spf_dns TEXT,
  schema_generation TEXT NOT NULL,
  PRIMARY KEY (tenant_id, report_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS dmarc_failure_report_by_source
  ON dmarc_failure_report (tenant_id, source_ip, arrival_date);

CREATE INDEX IF NOT EXISTS dmarc_failure_report_by_domain
  ON dmarc_failure_report (tenant_id, reported_domain, arrival_date);

-- Failure-report retention must remove every derived row, including the
-- append-only authenticity decision history. Keep that history immutable for
-- every other report type, and make parent failure-report deletion perform the
-- narrowly scoped cleanup itself.
DROP TRIGGER IF EXISTS report_authenticity_override_no_delete;

CREATE TABLE IF NOT EXISTS failure_report_purge_authorization (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, report_id)
) WITHOUT ROWID;

-- A purge can race a delayed queue delivery that has already read the raw
-- object. Keep a permanent, tenant-scoped tombstone so that late report or
-- triage writes cannot recreate data after the privacy deletion boundary.
CREATE TABLE IF NOT EXISTS failure_report_purge_tombstone (
  tenant_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  PRIMARY KEY (tenant_id, r2_key),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
) WITHOUT ROWID;

CREATE TRIGGER failure_report_purge_blocks_report_insert
BEFORE INSERT ON report
WHEN EXISTS (
  SELECT 1
  FROM failure_report_purge_tombstone
  WHERE tenant_id = NEW.tenant_id AND r2_key = NEW.r2_key
)
BEGIN
  SELECT RAISE(ABORT, 'failure-sensitive raw object was purged');
END;

CREATE TRIGGER failure_report_purge_blocks_triage_insert
BEFORE INSERT ON ingest_triage
WHEN EXISTS (
  SELECT 1
  FROM failure_report_purge_tombstone
  WHERE tenant_id = NEW.tenant_id AND r2_key = NEW.r2_key
)
BEGIN
  SELECT RAISE(ABORT, 'failure-sensitive raw object was purged');
END;

CREATE TRIGGER report_authenticity_override_no_delete
BEFORE DELETE ON report_authenticity_override
WHEN NOT EXISTS (
  SELECT 1
  FROM failure_report_purge_authorization
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.report_id
)
BEGIN
  SELECT RAISE(ABORT, 'report authenticity overrides are append-only');
END;

CREATE TRIGGER dmarc_failure_report_delete_authenticity_overrides
BEFORE DELETE ON report
WHEN OLD.report_type = 'dmarc-failure'
BEGIN
  DELETE FROM dmarc_failure_report
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.id;

  INSERT INTO failure_report_purge_authorization (tenant_id, report_id)
  VALUES (OLD.tenant_id, OLD.id);

  DELETE FROM report_authenticity_override
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.id;

  DELETE FROM failure_report_purge_authorization
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.id;
END;
