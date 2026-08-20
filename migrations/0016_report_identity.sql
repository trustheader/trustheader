-- Include report_type in the report replay identity. SQLite cannot alter a
-- table-owned UNIQUE constraint, so stage the complete dependent graph before
-- rebuilding the live parent table and restore it inside the same transaction.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE migration_0016_dmarc_auth_dkim (
  tenant_id TEXT,
  dmarc_row_id INTEGER,
  domain TEXT,
  selector TEXT,
  result TEXT,
  human_result TEXT
);
INSERT INTO migration_0016_dmarc_auth_dkim (
  tenant_id, dmarc_row_id, domain, selector, result, human_result
)
SELECT tenant_id, dmarc_row_id, domain, selector, result, human_result
FROM dmarc_auth_dkim;

CREATE TABLE migration_0016_dmarc_auth_spf (
  tenant_id TEXT,
  dmarc_row_id INTEGER,
  domain TEXT,
  scope TEXT,
  result TEXT
);
INSERT INTO migration_0016_dmarc_auth_spf (
  tenant_id, dmarc_row_id, domain, scope, result
)
SELECT tenant_id, dmarc_row_id, domain, scope, result
FROM dmarc_auth_spf;

CREATE TABLE migration_0016_dmarc_override (
  tenant_id TEXT,
  dmarc_row_id INTEGER,
  reason_type TEXT,
  comment TEXT
);
INSERT INTO migration_0016_dmarc_override (
  tenant_id, dmarc_row_id, reason_type, comment
)
SELECT tenant_id, dmarc_row_id, reason_type, comment
FROM dmarc_override;

CREATE TABLE migration_0016_tlsrpt_failure (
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
INSERT INTO migration_0016_tlsrpt_failure (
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

CREATE TABLE migration_0016_dmarc_row (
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
INSERT INTO migration_0016_dmarc_row (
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

CREATE TABLE migration_0016_tlsrpt_policy (
  id INTEGER,
  tenant_id TEXT,
  report_id INTEGER,
  policy_type TEXT,
  policy_domain TEXT,
  mx_host TEXT,
  success_count INTEGER,
  failure_count INTEGER
);
INSERT INTO migration_0016_tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
)
SELECT
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
FROM tlsrpt_policy;

CREATE TABLE migration_0016_dmarc_failure_report (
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
INSERT INTO migration_0016_dmarc_failure_report (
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

CREATE TABLE migration_0016_report_warning (
  tenant_id TEXT,
  report_id INTEGER,
  warning_index INTEGER,
  code TEXT,
  path TEXT,
  message TEXT
);
INSERT INTO migration_0016_report_warning (
  tenant_id, report_id, warning_index, code, path, message
)
SELECT tenant_id, report_id, warning_index, code, path, message
FROM report_warning;

CREATE TABLE migration_0016_report_authenticity_reason (
  tenant_id TEXT,
  report_id INTEGER,
  reason_index INTEGER,
  code TEXT,
  signal TEXT,
  detail TEXT
);
INSERT INTO migration_0016_report_authenticity_reason (
  tenant_id, report_id, reason_index, code, signal, detail
)
SELECT tenant_id, report_id, reason_index, code, signal, detail
FROM report_authenticity_reason;

CREATE TABLE migration_0016_report_authenticity_override (
  tenant_id TEXT,
  report_id INTEGER,
  override_id TEXT,
  decision TEXT,
  reason TEXT,
  actor TEXT,
  at TEXT
);
INSERT INTO migration_0016_report_authenticity_override (
  tenant_id, report_id, override_id, decision, reason, actor, at
)
SELECT tenant_id, report_id, override_id, decision, reason, actor, at
FROM report_authenticity_override;

CREATE TABLE migration_0016_report_authenticity_replay (
  tenant_id TEXT,
  report_id INTEGER,
  state TEXT,
  failure_detail TEXT,
  updated_at TEXT
);
INSERT INTO migration_0016_report_authenticity_replay (
  tenant_id, report_id, state, failure_detail, updated_at
)
SELECT tenant_id, report_id, state, failure_detail, updated_at
FROM report_authenticity_replay;

CREATE TABLE migration_0016_report_counts (
  report_type TEXT,
  row_count INTEGER
);
INSERT INTO migration_0016_report_counts (report_type, row_count)
SELECT report_type, COUNT(*)
FROM report
GROUP BY report_type;

CREATE TABLE report_replacement_0016 (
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
  authenticity_provenance_source TEXT
    CHECK (
      authenticity_provenance_source IS NULL OR
      authenticity_provenance_source IN (
        'email-routing-activity', 'operator-upload'
      )
    ),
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
  UNIQUE (tenant_id, id),
  UNIQUE (
    tenant_id, report_type, reporter_email, external_report_id,
    period_start, period_end
  ),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

INSERT INTO report_replacement_0016 (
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
  authenticity_provenance_source,
  authenticity_provenance_observed_at,
  authenticity_source_event_id,
  authenticity_confidence_score,
  authenticity_flagged,
  authenticity_excluded_by_default,
  authenticity_effective_disposition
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
  authenticity_provenance_source,
  authenticity_provenance_observed_at,
  authenticity_source_event_id,
  authenticity_confidence_score,
  authenticity_flagged,
  authenticity_excluded_by_default,
  authenticity_effective_disposition
FROM report;

-- Fail before deleting anything if any staging copy lost a row.
CREATE TABLE migration_0016_count_guard (
  difference INTEGER NOT NULL CHECK (difference = 0)
);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM report) -
         (SELECT COUNT(*) FROM report_replacement_0016);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_dkim) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_auth_dkim);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_spf) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_auth_spf);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_override) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_override);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_failure) -
         (SELECT COUNT(*) FROM migration_0016_tlsrpt_failure);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_row) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_row);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_policy) -
         (SELECT COUNT(*) FROM migration_0016_tlsrpt_policy);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM dmarc_failure_report) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_failure_report);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM report_warning) -
         (SELECT COUNT(*) FROM migration_0016_report_warning);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_reason) -
         (SELECT COUNT(*) FROM migration_0016_report_authenticity_reason);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_override) -
         (SELECT COUNT(*) FROM migration_0016_report_authenticity_override);
INSERT INTO migration_0016_count_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_replay) -
         (SELECT COUNT(*) FROM migration_0016_report_authenticity_replay);
DROP TABLE migration_0016_count_guard;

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

DROP TABLE report;
ALTER TABLE report_replacement_0016 RENAME TO report;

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
FROM migration_0016_dmarc_row;

INSERT INTO tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
)
SELECT
  id, tenant_id, report_id, policy_type, policy_domain, mx_host,
  success_count, failure_count
FROM migration_0016_tlsrpt_policy;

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
FROM migration_0016_dmarc_failure_report;

INSERT INTO report_warning (
  tenant_id, report_id, warning_index, code, path, message
)
SELECT tenant_id, report_id, warning_index, code, path, message
FROM migration_0016_report_warning;

INSERT INTO report_authenticity_reason (
  tenant_id, report_id, reason_index, code, signal, detail
)
SELECT tenant_id, report_id, reason_index, code, signal, detail
FROM migration_0016_report_authenticity_reason;

INSERT INTO report_authenticity_override (
  tenant_id, report_id, override_id, decision, reason, actor, at
)
SELECT tenant_id, report_id, override_id, decision, reason, actor, at
FROM migration_0016_report_authenticity_override;

INSERT INTO report_authenticity_replay (
  tenant_id, report_id, state, failure_detail, updated_at
)
SELECT tenant_id, report_id, state, failure_detail, updated_at
FROM migration_0016_report_authenticity_replay;

INSERT INTO dmarc_auth_dkim (
  tenant_id, dmarc_row_id, domain, selector, result, human_result
)
SELECT tenant_id, dmarc_row_id, domain, selector, result, human_result
FROM migration_0016_dmarc_auth_dkim;

INSERT INTO dmarc_auth_spf (
  tenant_id, dmarc_row_id, domain, scope, result
)
SELECT tenant_id, dmarc_row_id, domain, scope, result
FROM migration_0016_dmarc_auth_spf;

INSERT INTO dmarc_override (
  tenant_id, dmarc_row_id, reason_type, comment
)
SELECT tenant_id, dmarc_row_id, reason_type, comment
FROM migration_0016_dmarc_override;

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
FROM migration_0016_tlsrpt_failure;

-- Fail before commit if any restored table differs in row count.
CREATE TABLE migration_0016_restore_guard (
  difference INTEGER NOT NULL CHECK (difference = 0)
);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM report) -
         (SELECT COALESCE(SUM(row_count), 0)
          FROM migration_0016_report_counts);
INSERT INTO migration_0016_restore_guard
  SELECT COUNT(*)
  FROM (
    SELECT report_type, COUNT(*) AS row_count
    FROM report
    GROUP BY report_type
    EXCEPT
    SELECT report_type, row_count
    FROM migration_0016_report_counts
  );
INSERT INTO migration_0016_restore_guard
  SELECT COUNT(*)
  FROM (
    SELECT report_type, row_count
    FROM migration_0016_report_counts
    EXCEPT
    SELECT report_type, COUNT(*) AS row_count
    FROM report
    GROUP BY report_type
  );
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_dkim) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_auth_dkim);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_auth_spf) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_auth_spf);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_override) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_override);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_failure) -
         (SELECT COUNT(*) FROM migration_0016_tlsrpt_failure);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_row) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_row);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM tlsrpt_policy) -
         (SELECT COUNT(*) FROM migration_0016_tlsrpt_policy);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM dmarc_failure_report) -
         (SELECT COUNT(*) FROM migration_0016_dmarc_failure_report);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM report_warning) -
         (SELECT COUNT(*) FROM migration_0016_report_warning);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_reason) -
         (SELECT COUNT(*) FROM migration_0016_report_authenticity_reason);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_override) -
         (SELECT COUNT(*) FROM migration_0016_report_authenticity_override);
INSERT INTO migration_0016_restore_guard
  SELECT (SELECT COUNT(*) FROM report_authenticity_replay) -
         (SELECT COUNT(*) FROM migration_0016_report_authenticity_replay);
DROP TABLE migration_0016_restore_guard;

DROP TABLE migration_0016_dmarc_auth_dkim;
DROP TABLE migration_0016_dmarc_auth_spf;
DROP TABLE migration_0016_dmarc_override;
DROP TABLE migration_0016_tlsrpt_failure;
DROP TABLE migration_0016_dmarc_row;
DROP TABLE migration_0016_tlsrpt_policy;
DROP TABLE migration_0016_dmarc_failure_report;
DROP TABLE migration_0016_report_warning;
DROP TABLE migration_0016_report_authenticity_reason;
DROP TABLE migration_0016_report_authenticity_override;
DROP TABLE migration_0016_report_authenticity_replay;
DROP TABLE migration_0016_report_counts;

CREATE INDEX report_by_tenant_domain_received_at
  ON report (tenant_id, policy_domain, received_at DESC);
CREATE INDEX report_by_tenant_received_at
  ON report (tenant_id, received_at DESC);
CREATE INDEX report_by_tenant_receiver_discovery_method
  ON report (tenant_id, reporter_email, discovery_method, period_end DESC)
  WHERE discovery_method IS NOT NULL;

CREATE TRIGGER report_authenticity_shape_insert
BEFORE INSERT ON report
WHEN NOT (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_provenance_source IS NOT NULL AND
    NEW.authenticity_provenance_observed_at IS NOT NULL AND
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
        NEW.authenticity_source_event_id IS NOT NULL
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
)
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
WHEN NOT (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_provenance_source IS NOT NULL AND
    NEW.authenticity_provenance_observed_at IS NOT NULL AND
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
        NEW.authenticity_source_event_id IS NOT NULL
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;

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
