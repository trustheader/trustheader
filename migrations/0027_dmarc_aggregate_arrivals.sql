PRAGMA foreign_keys = ON;

-- Liveness is deliberately independent of analytics authenticity. This table
-- records one successfully parsed SMTP aggregate arrival per raw receipt and
-- monitored policy domain, including reports excluded from default analytics.
CREATE TABLE dmarc_aggregate_arrival (
  tenant_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  received_at TEXT NOT NULL,
  parsed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, r2_key, policy_domain),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, r2_key)
    REFERENCES ingest_receipt_event (tenant_id, r2_key)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, policy_domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE,
  CHECK (length(trim(r2_key)) > 0),
  CHECK (
    length(trim(policy_domain)) > 0
    AND policy_domain = lower(trim(policy_domain))
    AND substr(policy_domain, -1) <> '.'
  ),
  CHECK (length(trim(received_at)) > 0),
  CHECK (length(trim(parsed_at)) > 0)
) WITHOUT ROWID;

-- Reconstruct only identities supported by both a stored aggregate row and a
-- tenant receipt. Historical duplicates without a stored child are omitted;
-- no identity or timestamp is invented for them.
INSERT INTO dmarc_aggregate_arrival (
  tenant_id, r2_key, policy_domain, received_at, parsed_at
)
SELECT
  report.tenant_id,
  report.r2_key,
  domain.domain,
  MIN(receipt.received_at),
  MIN(COALESCE(receipt.parsed_at, report.received_at))
FROM report
INNER JOIN ingest_receipt_event AS receipt
  ON receipt.tenant_id = report.tenant_id
 AND receipt.r2_key = report.r2_key
INNER JOIN monitored_domain AS domain
  ON domain.tenant_id = report.tenant_id
 AND domain.domain = lower(report.policy_domain)
WHERE report.report_type = 'dmarc-aggregate'
  AND report.authenticity_provenance_source IS NOT 'operator-upload'
  AND receipt.diagnostics_provenance_category <> 'campaign-operator'
  AND domain.is_active = 1
  AND report.received_at >= domain.report_expectation_started_at
GROUP BY report.tenant_id, report.r2_key, domain.domain;

CREATE INDEX dmarc_aggregate_arrival_by_domain_received
  ON dmarc_aggregate_arrival (tenant_id, policy_domain, received_at DESC);
