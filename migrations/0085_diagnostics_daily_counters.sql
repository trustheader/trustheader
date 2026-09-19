CREATE TABLE diagnostics_daily_counters (
  tenant_id TEXT NOT NULL,
  day TEXT NOT NULL,
  tenant_attributed_received_payloads INTEGER NOT NULL DEFAULT 0,
  payloads_with_accepted_report_children INTEGER NOT NULL DEFAULT 0,
  accepted_report_children INTEGER NOT NULL DEFAULT 0,
  resolved_classification_records INTEGER NOT NULL DEFAULT 0,
  active_unresolved INTEGER NOT NULL DEFAULT 0,
  deduplicated_payloads INTEGER NOT NULL DEFAULT 0,
  dead_lettered_payloads INTEGER NOT NULL DEFAULT 0,
  external_dependency_failure_payloads INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

-- Cover affected-payload triage predicates and earliest duplicate; existing receipt
-- uniqueness and report_by_tenant_r2_key serve the other source lookups.
CREATE INDEX ingest_triage_diagnostics_payload
  ON ingest_triage (tenant_id, r2_key, kind, first_seen_at, resolved_at, reprocess_status);

-- Reconstruct before images only for affected payloads, then apply signed net deltas.
-- Unrestricted UPDATE also covers source identity and timestamp changes.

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

-- Retained-history backfill: contribution SELECT is byte-identical to the module.
INSERT INTO diagnostics_daily_counters (tenant_id, day, tenant_attributed_received_payloads, payloads_with_accepted_report_children, accepted_report_children, resolved_classification_records, active_unresolved, deduplicated_payloads, dead_lettered_payloads, external_dependency_failure_payloads)
WITH receipts AS (SELECT * FROM ingest_receipt_event),
reports AS (SELECT * FROM report),
triage AS (SELECT * FROM ingest_triage),
contributions AS (
SELECT receipt.tenant_id, strftime('%Y-%m-%d', receipt.received_at) AS day,
  1 AS tenant_attributed_received_payloads,
  EXISTS (SELECT 1 FROM reports WHERE reports.tenant_id = receipt.tenant_id AND reports.r2_key = receipt.r2_key) AS payloads_with_accepted_report_children,
  (SELECT COUNT(*) FROM reports WHERE reports.tenant_id = receipt.tenant_id AND reports.r2_key = receipt.r2_key) AS accepted_report_children,
  0 AS resolved_classification_records,
  EXISTS (SELECT 1 FROM triage WHERE triage.tenant_id = receipt.tenant_id AND triage.r2_key = receipt.r2_key AND triage.resolved_at IS NULL AND triage.reprocess_status != 'resolved') AS active_unresolved,
  0 AS deduplicated_payloads,
  (receipt.dead_lettered_at IS NOT NULL) AS dead_lettered_payloads,
  (receipt.external_dependency_failed_at IS NOT NULL) AS external_dependency_failure_payloads
FROM receipts AS receipt
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', resolved_at), 0, 0, 0, 1, 0, 0, 0, 0
FROM triage WHERE resolved_at IS NOT NULL
UNION ALL
SELECT tenant_id, strftime('%Y-%m-%d', MIN(first_seen_at)), 0, 0, 0, 0, 0, 1, 0, 0
FROM triage WHERE kind = 'duplicate' GROUP BY tenant_id, r2_key
)
SELECT tenant_id, day, SUM(tenant_attributed_received_payloads), SUM(payloads_with_accepted_report_children), SUM(accepted_report_children), SUM(resolved_classification_records), SUM(active_unresolved), SUM(deduplicated_payloads), SUM(dead_lettered_payloads), SUM(external_dependency_failure_payloads)
FROM contributions GROUP BY tenant_id, day;
