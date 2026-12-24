-- Scope TLS-RPT report identity by policy domain, envelope provenance, and
-- content digest while preserving the existing uniqueness key for non-TLS-RPT
-- report types. SQLite cannot alter a table-owned UNIQUE constraint, so stage
-- the dependent graph before rebuilding the report table and restore it inside
-- the same transaction.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE migration_0106_dmarc_auth_dkim (
  tenant_id TEXT,
  dmarc_row_id INTEGER,
  domain TEXT,
  selector TEXT,
  result TEXT,
  human_result TEXT
);
INSERT INTO migration_0106_dmarc_auth_dkim (
  tenant_id, dmarc_row_id, domain, selector, result, human_result
)
SELECT tenant_id, dmarc_row_id, domain, selector, result, human_result
FROM dmarc_auth_dkim;

CREATE TABLE migration_0106_dmarc_auth_spf (
  tenant_id TEXT,
  dmarc_row_id INTEGER,
  domain TEXT,
  scope TEXT,
  result TEXT
);
INSERT INTO migration_0106_dmarc_auth_spf (
  tenant_id, dmarc_row_id, domain, scope, result
)
SELECT tenant_id, dmarc_row_id, domain, scope, result
FROM dmarc_auth_spf;

CREATE TABLE migration_0106_dmarc_override (
  tenant_id TEXT,
  dmarc_row_id INTEGER,
  reason_type TEXT,
  comment TEXT
);
INSERT INTO migration_0106_dmarc_override (
  tenant_id, dmarc_row_id, reason_type, comment
)
SELECT tenant_id, dmarc_row_id, reason_type, comment
FROM dmarc_override;

CREATE TABLE migration_0106_tlsrpt_failure (
  tenant_id TEXT,
  tlsrpt_policy_id INTEGER,
  result_type TEXT,
  sending_mta_ip TEXT,
  receiving_mx_hostname TEXT,
  receiving_mx_helo TEXT,
  receiving_ip TEXT,
  failed_session_count INTEGER,
  additional_information TEXT,
  failure_reason_code TEXT
);
INSERT INTO migration_0106_tlsrpt_failure (
  tenant_id,
  tlsrpt_policy_id,
  result_type,
  sending_mta_ip,
  receiving_mx_hostname,
  receiving_mx_helo,
  receiving_ip,
  failed_session_count,
  additional_information,
  failure_reason_code
)
SELECT
  tenant_id,
  tlsrpt_policy_id,
  result_type,
  sending_mta_ip,
  receiving_mx_hostname,
  receiving_mx_helo,
  receiving_ip,
  failed_session_count,
  additional_information,
  failure_reason_code
FROM tlsrpt_failure;

CREATE TABLE migration_0106_dmarc_row (
  id INTEGER,
  tenant_id TEXT,
  report_id INTEGER,
  source_ip TEXT,
  count INTEGER,
  disposition TEXT,
  dkim_evaluated TEXT,
  spf_evaluated TEXT,
  header_from TEXT,
  envelope_from TEXT,
  envelope_to TEXT
);
INSERT INTO migration_0106_dmarc_row (
  id,
  tenant_id,
  report_id,
  source_ip,
  count,
  disposition,
  dkim_evaluated,
  spf_evaluated,
  header_from,
  envelope_from,
  envelope_to
)
SELECT
  id,
  tenant_id,
  report_id,
  source_ip,
  count,
  disposition,
  dkim_evaluated,
  spf_evaluated,
  header_from,
  envelope_from,
  envelope_to
FROM dmarc_row;

CREATE TABLE migration_0106_tlsrpt_policy (
  id INTEGER,
  tenant_id TEXT,
  report_id INTEGER,
  policy_type TEXT,
  policy_domain TEXT,
  mx_host TEXT,
  success_count INTEGER,
  failure_count INTEGER
);
INSERT INTO migration_0106_tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
)
SELECT
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
FROM tlsrpt_policy;

CREATE TABLE migration_0106_dmarc_failure_report (
  tenant_id TEXT,
  report_id INTEGER,
  feedback_type TEXT,
  auth_failure TEXT,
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
  schema_generation TEXT
);
INSERT INTO migration_0106_dmarc_failure_report (
  tenant_id,
  report_id,
  feedback_type,
  auth_failure,
  identity_alignment,
  delivery_result,
  reported_domain,
  source_ip,
  arrival_date,
  original_envelope_id,
  original_mail_from_domain,
  original_rcpt_to_domain,
  dkim_domain,
  dkim_selector,
  dkim_identity_domain,
  spf_dns,
  schema_generation
)
SELECT
  tenant_id,
  report_id,
  feedback_type,
  auth_failure,
  identity_alignment,
  delivery_result,
  reported_domain,
  source_ip,
  arrival_date,
  original_envelope_id,
  original_mail_from_domain,
  original_rcpt_to_domain,
  dkim_domain,
  dkim_selector,
  dkim_identity_domain,
  spf_dns,
  schema_generation
FROM dmarc_failure_report;

CREATE TABLE migration_0106_report_warning (
  tenant_id TEXT,
  report_id INTEGER,
  warning_index INTEGER,
  code TEXT,
  path TEXT,
  message TEXT
);
INSERT INTO migration_0106_report_warning (
  tenant_id, report_id, warning_index, code, path, message
)
SELECT tenant_id, report_id, warning_index, code, path, message
FROM report_warning;

CREATE TABLE migration_0106_report_authenticity_reason (
  tenant_id TEXT,
  report_id INTEGER,
  reason_index INTEGER,
  code TEXT,
  signal TEXT,
  detail TEXT
);
INSERT INTO migration_0106_report_authenticity_reason (
  tenant_id, report_id, reason_index, code, signal, detail
)
SELECT tenant_id, report_id, reason_index, code, signal, detail
FROM report_authenticity_reason;

CREATE TABLE migration_0106_report_authenticity_override (
  tenant_id TEXT,
  report_id INTEGER,
  override_id TEXT,
  decision TEXT,
  reason TEXT,
  actor TEXT,
  at TEXT,
  commit_order INTEGER
);
INSERT INTO migration_0106_report_authenticity_override (
  tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
)
SELECT tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
FROM report_authenticity_override;

CREATE TABLE migration_0106_report_authenticity_replay (
  tenant_id TEXT,
  report_id INTEGER,
  state TEXT,
  failure_detail TEXT,
  claim_token TEXT,
  updated_at TEXT
);
INSERT INTO migration_0106_report_authenticity_replay (
  tenant_id, report_id, state, failure_detail, claim_token, updated_at
)
SELECT tenant_id, report_id, state, failure_detail, claim_token, updated_at
FROM report_authenticity_replay;

CREATE TABLE migration_0106_bimi_reporting_evidence (
  tenant_id TEXT,
  report_id INTEGER,
  policy_domain TEXT,
  namespace TEXT,
  status TEXT,
  projection_json TEXT,
  observed_at TEXT
);
INSERT INTO migration_0106_bimi_reporting_evidence (
  tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
)
SELECT tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
FROM bimi_reporting_evidence;

CREATE TABLE migration_0106_spoof_incident_evidence (
  tenant_id TEXT,
  incident_id TEXT,
  observation_key TEXT,
  report_id INTEGER,
  source_ip TEXT,
  source_network TEXT,
  observed_at TEXT,
  volume INTEGER,
  verdict TEXT,
  verdict_quality TEXT,
  policy_domain TEXT,
  recipient_domain TEXT,
  reporter_org TEXT,
  report_period_start TEXT,
  report_period_end TEXT
);
INSERT INTO migration_0106_spoof_incident_evidence (
  tenant_id,
  incident_id,
  observation_key,
  report_id,
  source_ip,
  source_network,
  observed_at,
  volume,
  verdict,
  verdict_quality,
  policy_domain,
  recipient_domain,
  reporter_org,
  report_period_start,
  report_period_end
)
SELECT
  tenant_id,
  incident_id,
  observation_key,
  report_id,
  source_ip,
  source_network,
  observed_at,
  volume,
  verdict,
  verdict_quality,
  policy_domain,
  recipient_domain,
  reporter_org,
  report_period_start,
  report_period_end
FROM spoof_incident_evidence;

CREATE TABLE migration_0106_report_counts (
  report_type TEXT,
  row_count INTEGER
);
INSERT INTO migration_0106_report_counts (report_type, row_count)
SELECT report_type, COUNT(*)
FROM report
GROUP BY report_type;

CREATE TABLE report_replacement_0106 (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  report_type TEXT NOT NULL,
  reporter_org TEXT,
  reporter_email TEXT NOT NULL,
  external_report_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  schema_generation TEXT NOT NULL,
  received_at TEXT NOT NULL,
  record_count INTEGER NOT NULL,
  discovery_method TEXT
    CHECK (
      discovery_method IS NULL OR
      discovery_method IN ('psl', 'treewalk')
    ),
  raw_size INTEGER
    CHECK (raw_size IS NULL OR raw_size >= 0),
  sha256 TEXT
    CHECK (
      sha256 IS NULL OR
      (length(sha256) = 64 AND sha256 = lower(sha256))
    ),
  authenticity_envelope_from TEXT,
  authenticity_spf_aligned INTEGER
    CHECK (
      authenticity_spf_aligned IS NULL OR
      authenticity_spf_aligned IN (0, 1)
    ),
  authenticity_dkim_aligned INTEGER
    CHECK (
      authenticity_dkim_aligned IS NULL OR
      authenticity_dkim_aligned IN (0, 1)
    ),
  authenticity_assessed_at TEXT,
  authenticity_detail TEXT,
  authenticity_provenance_observed_at TEXT,
  authenticity_source_event_id TEXT,
  authenticity_confidence_score INTEGER
    CHECK (
      authenticity_confidence_score IS NULL OR
      authenticity_confidence_score BETWEEN 0 AND 100
    ),
  authenticity_flagged INTEGER
    CHECK (
      authenticity_flagged IS NULL OR authenticity_flagged IN (0, 1)
    ),
  authenticity_excluded_by_default INTEGER
    CHECK (
      authenticity_excluded_by_default IS NULL OR
      authenticity_excluded_by_default IN (0, 1)
    ),
  authenticity_effective_disposition TEXT
    CHECK (
      authenticity_effective_disposition IS NULL OR
      authenticity_effective_disposition IN ('include', 'exclude')
    ),
  raw_deleted_at TEXT,
  authenticity_provenance_source TEXT
    CHECK (
      authenticity_provenance_source IS NULL OR
      authenticity_provenance_source IN (
        'arc-sealed-receipt', 'operator-upload'
      )
    ),
  content_sha256 TEXT
    CHECK (
      content_sha256 IS NULL OR
      (length(content_sha256) = 64 AND content_sha256 = lower(content_sha256))
    ),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

INSERT INTO report_replacement_0106 (
  id,
  tenant_id,
  report_type,
  reporter_org,
  reporter_email,
  external_report_id,
  policy_domain,
  period_start,
  period_end,
  r2_key,
  schema_generation,
  received_at,
  record_count,
  discovery_method,
  raw_size,
  sha256,
  authenticity_envelope_from,
  authenticity_spf_aligned,
  authenticity_dkim_aligned,
  authenticity_assessed_at,
  authenticity_detail,
  authenticity_provenance_observed_at,
  authenticity_source_event_id,
  authenticity_confidence_score,
  authenticity_flagged,
  authenticity_excluded_by_default,
  authenticity_effective_disposition,
  raw_deleted_at,
  authenticity_provenance_source,
  content_sha256
)
SELECT
  id,
  tenant_id,
  report_type,
  reporter_org,
  reporter_email,
  external_report_id,
  policy_domain,
  period_start,
  period_end,
  r2_key,
  schema_generation,
  received_at,
  record_count,
  discovery_method,
  raw_size,
  sha256,
  authenticity_envelope_from,
  authenticity_spf_aligned,
  authenticity_dkim_aligned,
  authenticity_assessed_at,
  authenticity_detail,
  authenticity_provenance_observed_at,
  authenticity_source_event_id,
  authenticity_confidence_score,
  authenticity_flagged,
  authenticity_excluded_by_default,
  authenticity_effective_disposition,
  raw_deleted_at,
  authenticity_provenance_source,
  CASE WHEN report_type = 'tlsrpt' THEN sha256 ELSE NULL END
FROM report;

-- Fail before deleting anything if any staging copy lost a row.
CREATE TABLE migration_0106_count_guard (
  difference INTEGER NOT NULL CHECK (difference = 0)
);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM report) -
         (SELECT COUNT(*) FROM report_replacement_0106);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_dkim) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_auth_dkim);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_spf) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_auth_spf);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_override) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_override);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_failure) -
         (SELECT COUNT(*) FROM migration_0106_tlsrpt_failure);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_row) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_row);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_policy) -
         (SELECT COUNT(*) FROM migration_0106_tlsrpt_policy);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_failure_report) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_failure_report);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM report_warning) -
         (SELECT COUNT(*) FROM migration_0106_report_warning);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_reason) -
         (SELECT COUNT(*) FROM migration_0106_report_authenticity_reason);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_override) -
         (SELECT COUNT(*) FROM migration_0106_report_authenticity_override);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_replay) -
         (SELECT COUNT(*) FROM migration_0106_report_authenticity_replay);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM bimi_reporting_evidence) -
         (SELECT COUNT(*) FROM migration_0106_bimi_reporting_evidence);
INSERT INTO migration_0106_count_guard
  SELECT (SELECT COUNT(*) FROM spoof_incident_evidence) -
         (SELECT COUNT(*) FROM migration_0106_spoof_incident_evidence);
DROP TABLE migration_0106_count_guard;

-- The override history is append-only in normal operation. Its delete guard is
-- removed only for this staged round trip and recreated before commit.
DROP TRIGGER report_authenticity_override_no_delete;

DELETE FROM dmarc_auth_dkim;
DELETE FROM dmarc_auth_spf;
DELETE FROM dmarc_override;
DELETE FROM tlsrpt_failure;
DELETE FROM dmarc_row;
DELETE FROM tlsrpt_policy;
DELETE FROM dmarc_failure_report;
DELETE FROM report_warning;
DELETE FROM report_authenticity_reason;
DELETE FROM report_authenticity_override;
DELETE FROM report_authenticity_replay;
DELETE FROM bimi_reporting_evidence;
DELETE FROM spoof_incident_evidence;

-- Drop triggers on sibling tables that reference report so SQLite can validate
-- the schema during ALTER TABLE ... RENAME TO report, then recreate them before
-- commit.
DROP TRIGGER diagnostics_receipts_insert;
DROP TRIGGER diagnostics_receipts_update;
DROP TRIGGER diagnostics_receipts_delete;
DROP TRIGGER diagnostics_triage_insert;
DROP TRIGGER diagnostics_triage_update;
DROP TRIGGER diagnostics_triage_delete;

DROP TABLE report;
ALTER TABLE report_replacement_0106 RENAME TO report;

INSERT INTO dmarc_row (
  id,
  tenant_id,
  report_id,
  source_ip,
  count,
  disposition,
  dkim_evaluated,
  spf_evaluated,
  header_from,
  envelope_from,
  envelope_to
)
SELECT
  id,
  tenant_id,
  report_id,
  source_ip,
  count,
  disposition,
  dkim_evaluated,
  spf_evaluated,
  header_from,
  envelope_from,
  envelope_to
FROM migration_0106_dmarc_row;

INSERT INTO tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
)
SELECT
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
FROM migration_0106_tlsrpt_policy;

INSERT INTO dmarc_failure_report (
  tenant_id,
  report_id,
  feedback_type,
  auth_failure,
  identity_alignment,
  delivery_result,
  reported_domain,
  source_ip,
  arrival_date,
  original_envelope_id,
  original_mail_from_domain,
  original_rcpt_to_domain,
  dkim_domain,
  dkim_selector,
  dkim_identity_domain,
  spf_dns,
  schema_generation
)
SELECT
  tenant_id,
  report_id,
  feedback_type,
  auth_failure,
  identity_alignment,
  delivery_result,
  reported_domain,
  source_ip,
  arrival_date,
  original_envelope_id,
  original_mail_from_domain,
  original_rcpt_to_domain,
  dkim_domain,
  dkim_selector,
  dkim_identity_domain,
  spf_dns,
  schema_generation
FROM migration_0106_dmarc_failure_report;

INSERT INTO report_warning (
  tenant_id, report_id, warning_index, code, path, message
)
SELECT tenant_id, report_id, warning_index, code, path, message
FROM migration_0106_report_warning;

INSERT INTO report_authenticity_reason (
  tenant_id, report_id, reason_index, code, signal, detail
)
SELECT tenant_id, report_id, reason_index, code, signal, detail
FROM migration_0106_report_authenticity_reason;

INSERT INTO report_authenticity_override (
  tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
)
SELECT tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
FROM migration_0106_report_authenticity_override;

INSERT INTO report_authenticity_replay (
  tenant_id, report_id, state, failure_detail, claim_token, updated_at
)
SELECT tenant_id, report_id, state, failure_detail, claim_token, updated_at
FROM migration_0106_report_authenticity_replay;

INSERT INTO bimi_reporting_evidence (
  tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
)
SELECT tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
FROM migration_0106_bimi_reporting_evidence;

INSERT INTO spoof_incident_evidence (
  tenant_id,
  incident_id,
  observation_key,
  report_id,
  source_ip,
  source_network,
  observed_at,
  volume,
  verdict,
  verdict_quality,
  policy_domain,
  recipient_domain,
  reporter_org,
  report_period_start,
  report_period_end
)
SELECT
  tenant_id,
  incident_id,
  observation_key,
  report_id,
  source_ip,
  source_network,
  observed_at,
  volume,
  verdict,
  verdict_quality,
  policy_domain,
  recipient_domain,
  reporter_org,
  report_period_start,
  report_period_end
FROM migration_0106_spoof_incident_evidence;

INSERT INTO dmarc_auth_dkim (
  tenant_id, dmarc_row_id, domain, selector, result, human_result
)
SELECT tenant_id, dmarc_row_id, domain, selector, result, human_result
FROM migration_0106_dmarc_auth_dkim;

INSERT INTO dmarc_auth_spf (
  tenant_id, dmarc_row_id, domain, scope, result
)
SELECT tenant_id, dmarc_row_id, domain, scope, result
FROM migration_0106_dmarc_auth_spf;

INSERT INTO dmarc_override (
  tenant_id, dmarc_row_id, reason_type, comment
)
SELECT tenant_id, dmarc_row_id, reason_type, comment
FROM migration_0106_dmarc_override;

INSERT INTO tlsrpt_failure (
  tenant_id,
  tlsrpt_policy_id,
  result_type,
  sending_mta_ip,
  receiving_mx_hostname,
  receiving_mx_helo,
  receiving_ip,
  failed_session_count,
  additional_information,
  failure_reason_code
)
SELECT
  tenant_id,
  tlsrpt_policy_id,
  result_type,
  sending_mta_ip,
  receiving_mx_hostname,
  receiving_mx_helo,
  receiving_ip,
  failed_session_count,
  additional_information,
  failure_reason_code
FROM migration_0106_tlsrpt_failure;

CREATE TABLE migration_0106_restore_guard (
  difference INTEGER NOT NULL CHECK (difference = 0)
);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM report) -
         (SELECT COALESCE(SUM(row_count), 0)
          FROM migration_0106_report_counts);
INSERT INTO migration_0106_restore_guard
  SELECT COUNT(*)
  FROM (
    SELECT report_type, COUNT(*) AS row_count
    FROM report
    GROUP BY report_type
    EXCEPT
    SELECT report_type, row_count
    FROM migration_0106_report_counts
  );
INSERT INTO migration_0106_restore_guard
  SELECT COUNT(*)
  FROM (
    SELECT report_type, row_count
    FROM migration_0106_report_counts
    EXCEPT
    SELECT report_type, COUNT(*) AS row_count
    FROM report
    GROUP BY report_type
  );
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_dkim) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_auth_dkim);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_spf) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_auth_spf);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_override) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_override);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_failure) -
         (SELECT COUNT(*) FROM migration_0106_tlsrpt_failure);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_row) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_row);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_policy) -
         (SELECT COUNT(*) FROM migration_0106_tlsrpt_policy);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_failure_report) -
         (SELECT COUNT(*) FROM migration_0106_dmarc_failure_report);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM report_warning) -
         (SELECT COUNT(*) FROM migration_0106_report_warning);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_reason) -
         (SELECT COUNT(*) FROM migration_0106_report_authenticity_reason);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_override) -
         (SELECT COUNT(*) FROM migration_0106_report_authenticity_override);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_replay) -
         (SELECT COUNT(*) FROM migration_0106_report_authenticity_replay);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM bimi_reporting_evidence) -
         (SELECT COUNT(*) FROM migration_0106_bimi_reporting_evidence);
INSERT INTO migration_0106_restore_guard
  SELECT (SELECT COUNT(*) FROM spoof_incident_evidence) -
         (SELECT COUNT(*) FROM migration_0106_spoof_incident_evidence);
DROP TABLE migration_0106_restore_guard;

DROP TABLE migration_0106_dmarc_auth_dkim;
DROP TABLE migration_0106_dmarc_auth_spf;
DROP TABLE migration_0106_dmarc_override;
DROP TABLE migration_0106_tlsrpt_failure;
DROP TABLE migration_0106_dmarc_row;
DROP TABLE migration_0106_tlsrpt_policy;
DROP TABLE migration_0106_dmarc_failure_report;
DROP TABLE migration_0106_report_warning;
DROP TABLE migration_0106_report_authenticity_reason;
DROP TABLE migration_0106_report_authenticity_override;
DROP TABLE migration_0106_report_authenticity_replay;
DROP TABLE migration_0106_bimi_reporting_evidence;
DROP TABLE migration_0106_spoof_incident_evidence;
DROP TABLE migration_0106_report_counts;

CREATE UNIQUE INDEX report_identity_non_tlsrpt
  ON report (
    tenant_id,
    report_type,
    reporter_email,
    external_report_id,
    period_start,
    period_end
  )
  WHERE report_type != 'tlsrpt';

CREATE UNIQUE INDEX report_identity_tlsrpt
  ON report (
    tenant_id,
    policy_domain,
    reporter_email,
    external_report_id,
    period_start,
    period_end,
    authenticity_envelope_from,
    content_sha256
  )
  WHERE report_type = 'tlsrpt';

CREATE INDEX report_by_tenant_domain_received_at
  ON report (tenant_id, policy_domain, received_at DESC);
CREATE INDEX report_by_tenant_received_at
  ON report (tenant_id, received_at DESC);
CREATE INDEX report_by_tenant_receiver_discovery_method
  ON report (tenant_id, reporter_email, discovery_method, period_end DESC)
  WHERE discovery_method IS NOT NULL;
CREATE INDEX report_by_tenant_domain_type_period_end_authenticity
  ON report (
    tenant_id,
    policy_domain,
    report_type,
    period_end,
    authenticity_effective_disposition
  );
CREATE INDEX report_by_raw_archive_retention
  ON report (raw_deleted_at, report_type, received_at, tenant_id, r2_key);
CREATE INDEX report_by_tenant_r2_key
  ON report (tenant_id, r2_key);
CREATE INDEX report_by_r2_key ON report (r2_key);
CREATE INDEX report_by_received_at
  ON report (received_at, tenant_id, id);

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

CREATE TRIGGER report_authenticity_shape_insert
BEFORE INSERT ON report
WHEN CASE WHEN (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source IS NULL AND
        NEW.authenticity_provenance_observed_at IS NULL AND
        NEW.authenticity_source_event_id IS NULL
      ) OR (
        NEW.authenticity_provenance_source = 'arc-sealed-receipt' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NOT NULL AND
        trim(NEW.authenticity_source_event_id) <> ''
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
) THEN 0 ELSE 1 END = 1
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;

CREATE TRIGGER report_authenticity_shape_update
BEFORE UPDATE OF
  authenticity_provenance_source,
  authenticity_provenance_observed_at,
  authenticity_source_event_id,
  authenticity_confidence_score,
  authenticity_flagged,
  authenticity_excluded_by_default,
  authenticity_effective_disposition
ON report
WHEN CASE WHEN (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source IS NULL AND
        NEW.authenticity_provenance_observed_at IS NULL AND
        NEW.authenticity_source_event_id IS NULL
      ) OR (
        NEW.authenticity_provenance_source = 'arc-sealed-receipt' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NOT NULL AND
        trim(NEW.authenticity_source_event_id) <> ''
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
) THEN 0 ELSE 1 END = 1
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;

CREATE TRIGGER diagnostics_reports_insert
AFTER INSERT ON report
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT NEW.tenant_id, NEW.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after WHERE id != NEW.id),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_reports_update
AFTER UPDATE ON report
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT OLD.tenant_id, OLD.r2_key UNION SELECT NEW.tenant_id, NEW.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after WHERE id != NEW.id UNION ALL SELECT OLD.id, OLD.tenant_id, OLD.r2_key),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_reports_delete
AFTER DELETE ON report
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT OLD.tenant_id, OLD.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after UNION ALL SELECT OLD.id, OLD.tenant_id, OLD.r2_key),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_receipts_insert
AFTER INSERT ON ingest_receipt_event
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT NEW.tenant_id, NEW.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after WHERE id != NEW.id),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_receipts_update
AFTER UPDATE ON ingest_receipt_event
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT OLD.tenant_id, OLD.r2_key UNION SELECT NEW.tenant_id, NEW.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after WHERE id != NEW.id UNION ALL SELECT OLD.id, OLD.tenant_id, OLD.r2_key, OLD.received_at, OLD.dead_lettered_at, OLD.external_dependency_failed_at),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_receipts_delete
AFTER DELETE ON ingest_receipt_event
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT OLD.tenant_id, OLD.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after UNION ALL SELECT OLD.id, OLD.tenant_id, OLD.r2_key, OLD.received_at, OLD.dead_lettered_at, OLD.external_dependency_failed_at),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_triage_insert
AFTER INSERT ON ingest_triage
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT NEW.tenant_id, NEW.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after WHERE id != NEW.id),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_triage_update
AFTER UPDATE ON ingest_triage
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT OLD.tenant_id, OLD.r2_key UNION SELECT NEW.tenant_id, NEW.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after WHERE id != NEW.id UNION ALL SELECT OLD.id, OLD.tenant_id, OLD.r2_key, OLD.kind, OLD.first_seen_at, OLD.resolved_at, OLD.reprocess_status),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
END;

CREATE TRIGGER diagnostics_triage_delete
AFTER DELETE ON ingest_triage
BEGIN
  INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
  WITH affected(tenant_id, r2_key) AS (SELECT OLD.tenant_id, OLD.r2_key),
  receipts_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.received_at, source.dead_lettered_at, source.external_dependency_failed_at FROM ingest_receipt_event AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  receipts_before AS (SELECT * FROM receipts_after),
  reports_after AS (SELECT source.id, source.tenant_id, source.r2_key FROM report AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  reports_before AS (SELECT * FROM reports_after),
  triage_after AS (SELECT source.id, source.tenant_id, source.r2_key, source.kind, source.first_seen_at, source.resolved_at, source.reprocess_status FROM ingest_triage AS source JOIN affected ON affected.tenant_id = source.tenant_id AND affected.r2_key = source.r2_key),
  triage_before AS (SELECT * FROM triage_after UNION ALL SELECT OLD.id, OLD.tenant_id, OLD.r2_key, OLD.kind, OLD.first_seen_at, OLD.resolved_at, OLD.reprocess_status),
  before_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_before WHERE reports_before.tenant_id = receipt.tenant_id AND reports_before.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_before WHERE triage_before.tenant_id = receipt.tenant_id AND triage_before.r2_key = receipt.r2_key AND triage_before.resolved_at IS NULL AND triage_before.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_before AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_before WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_before WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  after_values AS (SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports_after WHERE reports_after.tenant_id = receipt.tenant_id AND reports_after.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage_after WHERE triage_after.tenant_id = receipt.tenant_id AND triage_after.r2_key = receipt.r2_key AND triage_after.resolved_at IS NULL AND triage_after.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts_after AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage_after WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage_after WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key),
  signed_values AS (SELECT tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads FROM after_values UNION ALL SELECT tenant_id, day, -tenant_attributed_received_payloads, -payloads_with_accepted_report_children, -accepted_report_children, -resolved_classification_records, -active_unresolved, -deduplicated_payloads, -dead_lettered_payloads, -external_dependency_failure_payloads FROM before_values)
  SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
  FROM signed_values GROUP BY tenant_id, day
  HAVING SUM(tenant_attributed_received_payloads) != 0 OR SUM(payloads_with_accepted_report_children) != 0 OR SUM(accepted_report_children) != 0 OR SUM(resolved_classification_records) != 0 OR SUM(active_unresolved) != 0 OR SUM(deduplicated_payloads) != 0 OR SUM(dead_lettered_payloads) != 0 OR SUM(external_dependency_failure_payloads) != 0
  ON CONFLICT (tenant_id, day) DO UPDATE SET
    tenant_attributed_received_payloads = tenant_attributed_received_payloads + excluded.tenant_attributed_received_payloads,
    payloads_with_accepted_report_children = payloads_with_accepted_report_children + excluded.payloads_with_accepted_report_children,
    accepted_report_children = accepted_report_children + excluded.accepted_report_children,
    resolved_classification_records = resolved_classification_records + excluded.resolved_classification_records,
    active_unresolved = active_unresolved + excluded.active_unresolved,
    deduplicated_payloads = deduplicated_payloads + excluded.deduplicated_payloads,
    dead_lettered_payloads = dead_lettered_payloads + excluded.dead_lettered_payloads,
    external_dependency_failure_payloads = external_dependency_failure_payloads + excluded.external_dependency_failure_payloads;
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
