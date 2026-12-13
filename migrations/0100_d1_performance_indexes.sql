-- D1 query-plan performance indexes for retention, overview, triage, diagnostics, and DKIM lookups.

CREATE INDEX IF NOT EXISTS report_by_received_at
  ON report (received_at, tenant_id, id);

CREATE INDEX IF NOT EXISTS assessment_run_by_tenant_started_at
  ON assessment_run (tenant_id, started_at, id);

CREATE INDEX IF NOT EXISTS ingest_receipt_event_by_received_at
  ON ingest_receipt_event (received_at);

CREATE INDEX IF NOT EXISTS ingest_triage_by_tenant_received_at
  ON ingest_triage (tenant_id, received_at);

CREATE INDEX IF NOT EXISTS dmarc_auth_dkim_by_tenant_domain
  ON dmarc_auth_dkim (tenant_id, domain);

CREATE INDEX IF NOT EXISTS dmarc_auth_dkim_by_tenant_selector
  ON dmarc_auth_dkim (tenant_id, selector);
