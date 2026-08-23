PRAGMA foreign_keys = ON;

-- Existing receipt rows predate persisted producer attribution. They remain
-- unknown unless a durable stored child or campaign classification proves the
-- producer. New writes always persist their trusted queue-producer origin.
ALTER TABLE ingest_receipt_event
ADD COLUMN ingest_origin TEXT NOT NULL DEFAULT 'unknown'
CHECK (ingest_origin IN ('smtp', 'operator-upload', 'http-tlsrpt', 'unknown'));

UPDATE ingest_receipt_event
SET ingest_origin = 'operator-upload'
WHERE diagnostics_provenance_category = 'campaign-operator'
   OR EXISTS (
     SELECT 1
     FROM report
     WHERE report.tenant_id = ingest_receipt_event.tenant_id
       AND report.r2_key = ingest_receipt_event.r2_key
       AND report.authenticity_provenance_source = 'operator-upload'
   );

UPDATE ingest_receipt_event
SET ingest_origin = 'smtp'
WHERE ingest_origin = 'unknown'
  AND EXISTS (
    SELECT 1
    FROM report
    WHERE report.tenant_id = ingest_receipt_event.tenant_id
      AND report.r2_key = ingest_receipt_event.r2_key
      AND report.report_type IN ('dmarc-aggregate', 'dmarc-failure')
      AND report.authenticity_provenance_source IS NOT 'operator-upload'
  );

CREATE INDEX ingest_receipt_event_by_tenant_origin_received
  ON ingest_receipt_event (tenant_id, ingest_origin, received_at DESC);

CREATE UNIQUE INDEX alert_rule_pipeline_quiet_by_tenant
  ON alert_rule (tenant_id, rule_type)
  WHERE subject_domain IS NULL AND rule_type = 'ingest-pipeline-quiet';

INSERT INTO alert_rule (
  tenant_id, rule_type, subject_domain, config_json,
  is_enabled, created_at, updated_at
)
SELECT
  domain.tenant_id,
  'ingest-pipeline-quiet',
  NULL,
  '{"configVersion":1,"delivery":"immediate","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"baselineWindowDays":null,"comparisonWindowDays":null,"suppressions":[],"parameters":{"severity":"critical"}}',
  0,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM monitored_domain AS domain
GROUP BY domain.tenant_id
HAVING NOT EXISTS (
  SELECT 1
  FROM alert_rule AS existing
  WHERE existing.tenant_id = domain.tenant_id
    AND existing.rule_type = 'ingest-pipeline-quiet'
    AND existing.subject_domain IS NULL
);
