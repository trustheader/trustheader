PRAGMA foreign_keys = ON;
BEGIN TRANSACTION;

INSERT INTO tenant (tenant_id, name, created_at)
VALUES ('demo', 'Fictional evaluation tenant', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days'))
ON CONFLICT (tenant_id) DO UPDATE SET name = excluded.name;

INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
VALUES (
  'demo', 'example.invalid', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-14 days'), 'central',
  'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 1
)
ON CONFLICT (tenant_id, domain) DO UPDATE SET
  ingest_mode = excluded.ingest_mode,
  report_token = excluded.report_token,
  is_active = excluded.is_active;

INSERT INTO report (
  id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
  policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count
)
VALUES
  (
    288000001, 'demo', 'dmarc-aggregate', 'Fictional receiver',
    'reports@receiver.example.invalid', 'fictional-report-001', 'example.invalid',
    unixepoch('now', '-2 days'), unixepoch('now', '-1 day'),
    'demo/raw/fictional-report-001.xml', 'rfc9990',
    strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day'), 1
  ),
  (
    288000007, 'demo', 'tlsrpt', 'Fictional receiver',
    'reports@receiver.example.invalid', 'fictional-tls-report-001', 'example.invalid',
    unixepoch('now', '-2 days'), unixepoch('now', '-1 day'),
    'demo/raw/fictional-tls-report-001.json', 'rfc8460',
    strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day'), 1
  )
ON CONFLICT (id) DO UPDATE SET
  report_type = excluded.report_type,
  reporter_org = excluded.reporter_org,
  reporter_email = excluded.reporter_email,
  external_report_id = excluded.external_report_id,
  period_start = excluded.period_start,
  period_end = excluded.period_end,
  received_at = excluded.received_at,
  record_count = excluded.record_count
WHERE report.tenant_id = 'demo';

INSERT INTO dmarc_row (
  id, tenant_id, report_id, source_ip, count, disposition, dkim_evaluated,
  spf_evaluated, header_from, envelope_from, envelope_to
)
SELECT
  288000002, 'demo', 288000001, '192.0.2.24', 64, 'none', 'pass', 'pass',
  'example.invalid', 'example.invalid', 'mail.example.invalid'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_row WHERE tenant_id = 'demo' AND id = 288000002
);

INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, selector, result, human_result)
SELECT 'demo', 288000002, 'example.invalid', 'fictional-2026', 'pass', 'pass'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_dkim
  WHERE tenant_id = 'demo' AND dmarc_row_id = 288000002 AND selector = 'fictional-2026'
);

INSERT INTO dmarc_auth_spf (tenant_id, dmarc_row_id, domain, scope, result)
SELECT 'demo', 288000002, 'example.invalid', 'mfrom', 'pass'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_spf
  WHERE tenant_id = 'demo' AND dmarc_row_id = 288000002 AND scope = 'mfrom'
);

INSERT INTO source (
  tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
  classification, first_seen, last_seen
)
VALUES (
  'demo', '192.0.2.24', 'mail.example.invalid', 1, 64496,
  'Fictional example network', 'fictional-example', 'transactional',
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 days'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')
)
ON CONFLICT (tenant_id, ip) DO UPDATE SET
  ptr = excluded.ptr,
  classification = excluded.classification,
  last_seen = excluded.last_seen;

INSERT INTO source_label (
  tenant_id, source_ip, label, note, is_approved, created_at, updated_at
)
SELECT
  'demo', '192.0.2.24', 'fictional', 'Demo fixture only', 1,
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 days'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')
WHERE NOT EXISTS (
  SELECT 1 FROM source_label
  WHERE tenant_id = 'demo' AND source_ip = '192.0.2.24' AND label = 'fictional'
);

INSERT INTO assessment_run (
  id, tenant_id, domain, started_at, finished_at, score, grade, outcome
)
VALUES (
  288000003, 'demo', 'example.invalid',
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day', '+1 second'),
  92, 'A', 'complete'
)
ON CONFLICT (id) DO UPDATE SET
  started_at = excluded.started_at,
  finished_at = excluded.finished_at,
  score = excluded.score,
  grade = excluded.grade,
  outcome = excluded.outcome
WHERE assessment_run.tenant_id = 'demo';

INSERT INTO assessment_finding (
  tenant_id, assessment_run_id, check_id, status, severity, observed, expected, detail
)
SELECT
  'demo', 288000003, 'dmarc-policy', 'pass', 'info', 'reject',
  'reject or quarantine', 'Fictional passing finding.'
WHERE NOT EXISTS (
  SELECT 1 FROM assessment_finding
  WHERE tenant_id = 'demo' AND assessment_run_id = 288000003
    AND check_id = 'dmarc-policy'
);

INSERT INTO mta_sts_policy (
  tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at
)
VALUES (
  'demo', 'example.invalid', 'DemoTesting001', 'testing',
  '["mx.example.invalid"]', 86400, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days')
)
ON CONFLICT (tenant_id, domain) DO UPDATE SET
  policy_id = excluded.policy_id,
  mode = excluded.mode,
  mx_patterns = excluded.mx_patterns,
  max_age = excluded.max_age,
  published_at = excluded.published_at;

INSERT INTO mta_sts_policy_version (
  id, tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at
)
VALUES (
  288000008, 'demo', 'example.invalid', 'DemoTesting001', 'testing', '["mx.example.invalid"]', 86400,
  'version: STSv1' || char(13, 10) || 'mode: testing' || char(13, 10) ||
  'mx: mx.example.invalid' || char(13, 10) || 'max_age: 86400' || char(13, 10),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days'),
  (SELECT published_at FROM mta_sts_policy
   WHERE tenant_id = 'demo' AND domain = 'example.invalid' AND policy_id = 'DemoTesting001')
)
ON CONFLICT (id) DO UPDATE SET
  policy_id = excluded.policy_id,
  mode = excluded.mode,
  mx_patterns = excluded.mx_patterns,
  max_age = excluded.max_age,
  body = excluded.body,
  published_at = excluded.published_at
WHERE mta_sts_policy_version.tenant_id = 'demo';

INSERT INTO tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
)
VALUES (
  288000004, 'demo', 288000007, 'sts', 'example.invalid',
  'mx.example.invalid', 12, 1
)
ON CONFLICT (id) DO UPDATE SET
  report_id = excluded.report_id,
  success_count = excluded.success_count,
  failure_count = excluded.failure_count
WHERE tlsrpt_policy.tenant_id = 'demo';

INSERT INTO tlsrpt_failure (
  tenant_id, tlsrpt_policy_id, result_type, sending_mta_ip, receiving_mx_hostname,
  receiving_mx_helo, receiving_ip, failed_session_count, additional_information,
  failure_reason_code
)
SELECT
  'demo', 288000004, 'certificate-mismatch', '192.0.2.25', 'mx.example.invalid',
  'helo.example.invalid', '192.0.2.26', 1, 'Fictional failure detail.', 'fictional'
WHERE NOT EXISTS (
  SELECT 1 FROM tlsrpt_failure
  WHERE tenant_id = 'demo' AND tlsrpt_policy_id = 288000004
    AND result_type = 'certificate-mismatch'
);

INSERT INTO alert_rule (
  id, tenant_id, rule_type, config_json, is_enabled, created_at, updated_at
)
VALUES (
  288000005, 'demo', 'new-sender',
  '{"configVersion":1,"delivery":"digest","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"baselineWindowDays":null,"comparisonWindowDays":null,"suppressions":[],"parameters":{"severity":"warn"}}',
  0,
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 days'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day')
)
ON CONFLICT (id) DO UPDATE SET
  rule_type = excluded.rule_type,
  config_json = excluded.config_json,
  is_enabled = 0,
  updated_at = excluded.updated_at
WHERE alert_rule.tenant_id = 'demo';

INSERT INTO alert_event (
  id, tenant_id, alert_rule_id, domain, event_type, severity, detail, created_at, delivered_at
)
VALUES (
  288000006, 'demo', 288000005, 'example.invalid', 'new-sender', 'info',
  'Fictional historical event.', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day'), NULL
)
ON CONFLICT (id) DO UPDATE SET
  event_type = excluded.event_type,
  detail = excluded.detail,
  created_at = excluded.created_at
WHERE alert_event.tenant_id = 'demo';

COMMIT;
