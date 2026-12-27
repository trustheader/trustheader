-- Bound 5-minute and daily processor maintenance scans on D1.

CREATE INDEX IF NOT EXISTS ingest_triage_by_screened_unclassified_open
  ON ingest_triage (tenant_id, r2_key, id)
  WHERE kind = 'unknown'
    AND error_code = 'unclassified-payload'
    AND reprocess_status != 'resolved'
    AND resolved_at IS NULL
    AND reconciliation_screened_at IS NOT NULL
    AND reconciliation_target_type IS NULL;

CREATE INDEX IF NOT EXISTS ingest_triage_by_unscreened_unclassified_open
  ON ingest_triage (kind, error_code, reconciliation_screened_at, tenant_id, r2_key, id)
  WHERE reprocess_status != 'resolved'
    AND resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS report_by_tenant_failure_received_at
  ON report (tenant_id, report_type, received_at, id)
  WHERE report_type = 'dmarc-failure';

CREATE INDEX IF NOT EXISTS ingest_triage_by_tenant_failure_hint_received_at
  ON ingest_triage (tenant_id, report_type_hint, received_at, r2_key)
  WHERE report_type_hint = 'dmarc-failure';

CREATE INDEX IF NOT EXISTS ingest_triage_by_tenant_failure_detected_received_at
  ON ingest_triage (tenant_id, detected_report_type, received_at, r2_key)
  WHERE detected_report_type = 'dmarc-failure';

CREATE INDEX IF NOT EXISTS ingest_triage_by_tenant_failure_requested_received_at
  ON ingest_triage (tenant_id, requested_report_type, received_at, r2_key)
  WHERE requested_report_type = 'dmarc-failure';

CREATE INDEX IF NOT EXISTS correspondent_by_tenant_observed_count
  ON correspondent (tenant_id, observed_count DESC, sender_domain);

CREATE INDEX IF NOT EXISTS report_authenticity_replay_by_pending_updated_at
  ON report_authenticity_replay (updated_at, tenant_id, report_id)
  WHERE state = 'pending';
