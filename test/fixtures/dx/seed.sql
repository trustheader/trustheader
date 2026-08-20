PRAGMA foreign_keys = ON;

INSERT INTO tenant (tenant_id, name, created_at)
VALUES ('default', 'Synthetic tenant', '2026-08-17T18:00:00Z')
ON CONFLICT (tenant_id) DO UPDATE SET
  name = excluded.name,
  created_at = excluded.created_at;

INSERT INTO monitored_domain (
  tenant_id, domain, added_at, ingest_mode, report_token, is_active
)
VALUES (
  'default', 'example.invalid', '2026-08-17T18:00:00Z', 'central',
  '0123456789abcdef0123456789abcdef0123456789abcdef', 1
)
ON CONFLICT (tenant_id, domain) DO UPDATE SET
  ingest_mode = excluded.ingest_mode,
  report_token = excluded.report_token,
  is_active = excluded.is_active;

INSERT INTO ingest_address (
  tenant_id, policy_domain, ingest_mode, address_kind, address_key,
  state, created_at, updated_at
)
VALUES (
  'default', 'example.invalid', 'central', 'central-token',
  '0123456789abcdef0123456789abcdef0123456789abcdef', 'active',
  '2026-08-17T18:00:00Z', '2026-08-17T18:00:00Z'
)
ON CONFLICT (tenant_id, policy_domain, address_kind, address_key)
DO UPDATE SET
  ingest_mode = excluded.ingest_mode,
  state = excluded.state,
  updated_at = excluded.updated_at;

INSERT INTO report (
  id, tenant_id, report_type, reporter_org, reporter_email,
  external_report_id, policy_domain, period_start, period_end, r2_key,
  schema_generation, received_at, record_count
)
VALUES (
  9001, 'default', 'dmarc-aggregate', 'Synthetic reporter',
  'reports@reporter.example.invalid', 'synthetic-report-001',
  'example.invalid', 1786982400, 1787068800,
  'raw/dmarc-aggregate/2026-08-17/01J5SYNTHETICREPORT000000000.xml',
  'rfc9990', '2026-08-17T18:00:00Z', 1
)
ON CONFLICT (id) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  report_type = excluded.report_type,
  reporter_org = excluded.reporter_org,
  reporter_email = excluded.reporter_email,
  external_report_id = excluded.external_report_id,
  policy_domain = excluded.policy_domain,
  period_start = excluded.period_start,
  period_end = excluded.period_end,
  r2_key = excluded.r2_key,
  schema_generation = excluded.schema_generation,
  received_at = excluded.received_at,
  record_count = excluded.record_count;

INSERT INTO dmarc_row (
  id, tenant_id, report_id, source_ip, count, disposition,
  dkim_evaluated, spf_evaluated, header_from, envelope_from, envelope_to
)
SELECT
  9101, 'default', 9001, '192.0.2.1', 42, 'none',
  'pass', 'pass', 'example.invalid', 'example.invalid',
  'reports.example.invalid'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_row WHERE tenant_id = 'default' AND id = 9101
);

INSERT INTO dmarc_auth_dkim (
  tenant_id, dmarc_row_id, domain, selector, result, human_result
)
SELECT 'default', 9101, 'example.invalid', 'synthetic', 'pass', 'pass'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_dkim
  WHERE tenant_id = 'default' AND dmarc_row_id = 9101
    AND domain = 'example.invalid' AND selector = 'synthetic'
);

INSERT INTO dmarc_auth_spf (
  tenant_id, dmarc_row_id, domain, scope, result
)
SELECT 'default', 9101, 'example.invalid', 'mfrom', 'pass'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_spf
  WHERE tenant_id = 'default' AND dmarc_row_id = 9101
    AND domain = 'example.invalid' AND scope = 'mfrom'
);

INSERT INTO source (
  tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
  classification, first_seen, last_seen
)
VALUES (
  'default', '192.0.2.1', 'mail.example.invalid', 1, 64500,
  'Synthetic network', 'synthetic-network', 'transactional',
  '2026-08-17T18:00:00Z', '2026-08-17T18:00:00Z'
)
ON CONFLICT (tenant_id, ip) DO UPDATE SET
  ptr = excluded.ptr,
  fcrdns_ok = excluded.fcrdns_ok,
  asn = excluded.asn,
  as_org = excluded.as_org,
  provider_key = excluded.provider_key,
  classification = excluded.classification,
  last_seen = excluded.last_seen;

INSERT INTO source_label (
  tenant_id, source_ip, label, note, is_approved, created_at, updated_at
)
SELECT
  'default', '192.0.2.1', 'synthetic', 'Local development fixture', 1,
  '2026-08-17T18:00:00Z', '2026-08-17T18:00:00Z'
WHERE NOT EXISTS (
  SELECT 1 FROM source_label
  WHERE tenant_id = 'default' AND source_ip = '192.0.2.1'
    AND label = 'synthetic'
);

INSERT INTO assessment_run (
  id, tenant_id, domain, started_at, finished_at, score, grade, outcome
)
VALUES (
  9201, 'default', 'example.invalid', '2026-08-17T18:01:00Z',
  '2026-08-17T18:01:01Z', 0.92, 'A', 'complete'
)
ON CONFLICT (id) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  domain = excluded.domain,
  started_at = excluded.started_at,
  finished_at = excluded.finished_at,
  score = excluded.score,
  grade = excluded.grade,
  outcome = excluded.outcome;

INSERT INTO assessment_finding (
  tenant_id, assessment_run_id, check_id, status, severity,
  observed, expected, detail
)
SELECT
  'default', 9201, 'dmarc-policy-published', 'pass', 'info',
  'reject', 'reject or quarantine', 'Synthetic passing finding.'
WHERE NOT EXISTS (
  SELECT 1 FROM assessment_finding
  WHERE tenant_id = 'default' AND assessment_run_id = 9201
    AND check_id = 'dmarc-policy-published'
);

INSERT INTO mta_sts_policy (
  tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at
)
VALUES (
  'default', 'example.invalid', 'synthetic-policy-001', 'testing',
  '["mx.example.invalid"]', 86400, '2026-08-17T18:00:00Z'
)
ON CONFLICT (tenant_id, domain) DO UPDATE SET
  policy_id = excluded.policy_id,
  mode = excluded.mode,
  mx_patterns = excluded.mx_patterns,
  max_age = excluded.max_age,
  published_at = excluded.published_at;

INSERT INTO tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain,
  mx_host, success_count, failure_count
)
VALUES (
  9301, 'default', 9001, 'sts', 'example.invalid',
  'mx.example.invalid', 8, 1
)
ON CONFLICT (id) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  report_id = excluded.report_id,
  policy_type = excluded.policy_type,
  policy_domain = excluded.policy_domain,
  mx_host = excluded.mx_host,
  success_count = excluded.success_count,
  failure_count = excluded.failure_count;

INSERT INTO tlsrpt_failure (
  tenant_id, tlsrpt_policy_id, result_type, sending_mta_ip,
  receiving_mx_hostname, receiving_mx_helo, receiving_ip,
  failed_session_count, additional_information, failure_reason_code
)
SELECT
  'default', 9301, 'certificate-mismatch', '192.0.2.1',
  'mx.example.invalid', 'helo.example.invalid', '192.0.2.2',
  1, 'Synthetic failure detail.', 'synthetic'
WHERE NOT EXISTS (
  SELECT 1 FROM tlsrpt_failure
  WHERE tenant_id = 'default' AND tlsrpt_policy_id = 9301
    AND result_type = 'certificate-mismatch'
);

INSERT INTO alert_rule (
  id, tenant_id, rule_type, config_json, is_enabled, created_at, updated_at
)
VALUES (
  9401, 'default', 'new-source', '{"threshold":1}', 1,
  '2026-08-17T18:00:00Z', '2026-08-17T18:00:00Z'
)
ON CONFLICT (id) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  rule_type = excluded.rule_type,
  config_json = excluded.config_json,
  is_enabled = excluded.is_enabled,
  updated_at = excluded.updated_at;

INSERT INTO alert_event (
  id, tenant_id, alert_rule_id, domain, event_type, severity,
  detail, created_at, delivered_at
)
VALUES (
  9501, 'default', 9401, 'example.invalid', 'new-source', 'info',
  'Synthetic alert event.', '2026-08-17T18:02:00Z', NULL
)
ON CONFLICT (id) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  alert_rule_id = excluded.alert_rule_id,
  domain = excluded.domain,
  event_type = excluded.event_type,
  severity = excluded.severity,
  detail = excluded.detail,
  created_at = excluded.created_at,
  delivered_at = excluded.delivered_at;
