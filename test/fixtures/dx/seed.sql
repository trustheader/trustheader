PRAGMA foreign_keys = ON;

INSERT INTO tenant (tenant_id, name, created_at)
VALUES ('default', 'Synthetic tenant', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-30 days'))
ON CONFLICT (tenant_id) DO NOTHING;
SELECT 'tenant' AS seed_class, changes() AS direct_changes;

INSERT INTO monitored_domain (
  tenant_id, domain, added_at, ingest_mode, report_token, is_active
)
VALUES (
  'default', 'example.invalid', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-14 days'), 'central',
  '0123456789abcdef0123456789abcdef0123456789abcdef', 1
)
ON CONFLICT (tenant_id, domain) DO UPDATE SET
  ingest_mode = excluded.ingest_mode,
  report_token = excluded.report_token,
  is_active = excluded.is_active;
SELECT 'monitored_domain' AS seed_class, changes() AS direct_changes;

INSERT INTO ingest_address (
  tenant_id, policy_domain, ingest_mode, address_kind, address_key,
  state, created_at, updated_at
)
VALUES (
  'default', 'example.invalid', 'central', 'central-token',
  '0123456789abcdef0123456789abcdef0123456789abcdef', 'active',
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-14 days'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-14 days')
)
ON CONFLICT (tenant_id, policy_domain, address_kind, address_key)
DO UPDATE SET
  ingest_mode = excluded.ingest_mode,
  state = excluded.state,
  updated_at = excluded.updated_at;
SELECT 'ingest_address' AS seed_class, changes() AS direct_changes;

INSERT INTO identity_role (tenant_id, identity_key, role, updated_at, updated_by)
VALUES ('default', 'local-seeded-admin', 'admin', datetime('now'), 'seed-operator')
ON CONFLICT (tenant_id, identity_key) DO UPDATE SET
  role = excluded.role,
  updated_at = excluded.updated_at,
  updated_by = excluded.updated_by;
SELECT 'identity_role' AS seed_class, changes() AS direct_changes;

-- Receipt evidence (raw_size, sha256, authenticity_envelope_from) is
-- populated on every corpus report so the receipt-evidence surface shows
-- recorded evidence on a freshly built environment. The sizes and digests are
-- fictional: no archived bytes exist behind these keys.
INSERT INTO report (
  id, tenant_id, report_type, reporter_org, reporter_email,
  external_report_id, policy_domain, period_start, period_end, r2_key,
  schema_generation, received_at, record_count, raw_size, sha256,
  authenticity_envelope_from
)
VALUES
  (
    9001, 'default', 'dmarc-aggregate', 'Synthetic reporter',
    'reports@reporter.example.invalid', 'synthetic-report-001',
    'example.invalid', unixepoch('now', '-5 days'), unixepoch('now', '-4 days'),
    'raw/dmarc-aggregate/2026-08-17/01J5SYNTHETICREPORT000000000.xml',
    'rfc9990', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-4 days'), 1, 1024,
    '5eed000000000000000000000000000000000000000000000000000000009001',
    'reports@reporter.example.invalid'
  ),
  (
    9002, 'default', 'tlsrpt', 'Synthetic reporter',
    'reports@reporter.example.invalid', 'synthetic-tls-report-001',
    'example.invalid', unixepoch('now', '-5 days'), unixepoch('now', '-4 days'),
    'raw/tlsrpt/2026-08-17/01J5SYNTHETICTLSREPORT00000.json',
    'rfc8460', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-4 days'), 1, 1024,
    '5eed000000000000000000000000000000000000000000000000000000009002',
    'reports@reporter.example.invalid'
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
  record_count = excluded.record_count,
  raw_size = excluded.raw_size,
  sha256 = excluded.sha256,
  authenticity_envelope_from = excluded.authenticity_envelope_from;
SELECT 'report' AS seed_class, changes() AS direct_changes;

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
SELECT 'dmarc_row' AS seed_class, changes() AS direct_changes;

INSERT INTO dmarc_auth_dkim (
  tenant_id, dmarc_row_id, domain, selector, result, human_result
)
SELECT 'default', 9101, 'example.invalid', 'synthetic', 'pass', 'pass'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_dkim
  WHERE tenant_id = 'default' AND dmarc_row_id = 9101
    AND domain = 'example.invalid' AND selector = 'synthetic'
);
SELECT 'dmarc_auth_dkim' AS seed_class, changes() AS direct_changes;

INSERT INTO dmarc_auth_spf (
  tenant_id, dmarc_row_id, domain, scope, result
)
SELECT 'default', 9101, 'example.invalid', 'mfrom', 'pass'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_spf
  WHERE tenant_id = 'default' AND dmarc_row_id = 9101
    AND domain = 'example.invalid' AND scope = 'mfrom'
);
SELECT 'dmarc_auth_spf' AS seed_class, changes() AS direct_changes;

INSERT INTO source (
  tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key,
  classification, first_seen, last_seen
)
VALUES (
  'default', '192.0.2.1', 'mail.example.invalid', 1, 64500,
  'Synthetic network', 'synthetic-network', 'transactional',
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-4 days')
)
ON CONFLICT (tenant_id, ip) DO UPDATE SET
  ptr = excluded.ptr,
  fcrdns_ok = excluded.fcrdns_ok,
  asn = excluded.asn,
  as_org = excluded.as_org,
  provider_key = excluded.provider_key,
  classification = excluded.classification,
  last_seen = excluded.last_seen;
SELECT 'source' AS seed_class, changes() AS direct_changes;

INSERT INTO source_label (
  tenant_id, source_ip, label, note, is_approved, created_at, updated_at
)
SELECT
  'default', '192.0.2.1', 'synthetic', 'Local development fixture', 1,
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-4 days')
WHERE NOT EXISTS (
  SELECT 1 FROM source_label
  WHERE tenant_id = 'default' AND source_ip = '192.0.2.1'
    AND label = 'synthetic'
);
SELECT 'source_label' AS seed_class, changes() AS direct_changes;

-- 9202 is an earlier run identical in summary to 9201, so assessment history
-- shows identical consecutive runs on a freshly built environment.
INSERT INTO assessment_run (
  id, tenant_id, domain, started_at, finished_at, score, grade, outcome
)
VALUES
  (9201, 'default', 'example.invalid', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-1 day', '+1 second'), 92, 'A', 'complete'),
  (9202, 'default', 'example.invalid', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 days'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-2 days', '+1 second'), 92, 'A', 'complete')
ON CONFLICT (id) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  domain = excluded.domain,
  started_at = excluded.started_at,
  finished_at = excluded.finished_at,
  score = excluded.score,
  grade = excluded.grade,
  outcome = excluded.outcome;
SELECT 'assessment_run' AS seed_class, changes() AS direct_changes;

INSERT INTO assessment_finding (
  tenant_id, assessment_run_id, check_id, status, severity,
  observed, expected, detail
)
SELECT
  'default', 9201, 'dmarc-policy', 'pass', 'info',
  'reject', 'reject or quarantine', 'Synthetic passing finding.'
WHERE NOT EXISTS (
  SELECT 1 FROM assessment_finding
  WHERE tenant_id = 'default' AND assessment_run_id = 9201
    AND check_id = 'dmarc-policy'
);
SELECT 'assessment_finding' AS seed_class, changes() AS direct_changes;

INSERT INTO mta_sts_policy (
  tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at
)
VALUES (
  'default', 'example.invalid', 'SeedTestingB', 'testing',
  '["mx-b.example.invalid"]', 86400, strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days')
)
ON CONFLICT (tenant_id, domain) DO UPDATE SET
  policy_id = excluded.policy_id,
  mode = excluded.mode,
  mx_patterns = excluded.mx_patterns,
  max_age = excluded.max_age,
  published_at = excluded.published_at;
SELECT 'mta_sts_policy' AS seed_class, changes() AS direct_changes;

INSERT INTO tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain,
  mx_host, success_count, failure_count
)
VALUES (
  9301, 'default', 9002, 'sts', 'example.invalid',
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
SELECT 'tlsrpt_policy' AS seed_class, changes() AS direct_changes;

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
SELECT 'tlsrpt_failure' AS seed_class, changes() AS direct_changes;

INSERT INTO alert_rule (
  id, tenant_id, rule_type, config_json, is_enabled, created_at, updated_at
)
VALUES (
  9401, 'default', 'new-sender', '{"configVersion":1,"delivery":"digest","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"baselineWindowDays":null,"comparisonWindowDays":null,"suppressions":[],"parameters":{"severity":"warn"},"_seed":"dx-corpus"}', 1,
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-5 days')
)
ON CONFLICT (id) DO UPDATE SET
  tenant_id = excluded.tenant_id,
  rule_type = excluded.rule_type,
  config_json = excluded.config_json,
  is_enabled = excluded.is_enabled,
  updated_at = excluded.updated_at;
SELECT 'alert_rule' AS seed_class, changes() AS direct_changes;

INSERT INTO alert_event (
  id, tenant_id, alert_rule_id, domain, event_type, severity,
  detail, created_at, delivered_at
)
VALUES (
  9501, 'default', 9401, 'example.invalid', 'new-sender', 'info',
  'Synthetic alert event.', strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-4 days'), NULL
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
SELECT 'alert_event' AS seed_class, changes() AS direct_changes;

-- Wave 25 seeded-corpus markers. Every value is fictional and reserved for
-- local development. Timestamps that model recent observation deliberately
-- derive from SQLite's local clock so the 7/30/90-day consumers remain useful.
INSERT INTO monitored_domain (
  tenant_id, domain, added_at, ingest_mode, report_token, is_active, intentionally_non_sending
)
VALUES
  ('default', 'archive.example.invalid', datetime('now', '-45 days'), 'central',
   '111111111111111111111111111111111111111111111111', 1, 1),
  ('default', 'waiting.example.invalid', datetime('now', '-10 days'), 'central',
   '222222222222222222222222222222222222222222222222', 1, 0),
  ('default', 'inactive.example.invalid', datetime('now', '-10 days'), 'central',
   '333333333333333333333333333333333333333333333333', 0, 0),
  ('default', 'unavailable.example.invalid', datetime('now', '-10 days'), 'central',
   '444444444444444444444444444444444444444444444444', 1, 0),
  ('default', 'uncovered.invalid', datetime('now', '-10 days'), 'central',
   '555555555555555555555555555555555555555555555555', 1, 0)
ON CONFLICT (tenant_id, domain) DO UPDATE SET
  is_active = excluded.is_active,
  intentionally_non_sending = excluded.intentionally_non_sending;
SELECT 'monitored_domain' AS seed_class, changes() AS direct_changes;

INSERT INTO ingest_address (
  tenant_id, policy_domain, ingest_mode, address_kind, address_key, state, created_at, updated_at
)
VALUES
  ('default', 'archive.example.invalid', 'central', 'central-token',
   '111111111111111111111111111111111111111111111111', 'active', datetime('now'), datetime('now')),
  ('default', 'waiting.example.invalid', 'central', 'central-token',
   '222222222222222222222222222222222222222222222222', 'active', datetime('now'), datetime('now')),
  ('default', 'unavailable.example.invalid', 'central', 'central-token',
   '444444444444444444444444444444444444444444444444', 'active', datetime('now'), datetime('now')),
  ('default', 'uncovered.invalid', 'central', 'central-token',
   '555555555555555555555555555555555555555555555555', 'active', datetime('now'), datetime('now'))
ON CONFLICT (tenant_id, policy_domain, address_kind, address_key) DO UPDATE SET
  state = excluded.state,
  updated_at = excluded.updated_at;
SELECT 'ingest_address' AS seed_class, changes() AS direct_changes;

INSERT INTO report (
  id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
  policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count,
  raw_size, sha256, authenticity_envelope_from
)
VALUES
  (10001, 'default', 'dmarc-aggregate', 'Current Fictional Receiver',
   'current@receiver.example.invalid', 'seed-current-01', 'example.invalid',
   unixepoch('now', '-3 days'), unixepoch('now', '-2 days'),
   'seed/raw/current-01.xml', 'rfc9990', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 days'), 3,
   2048, '5eed000000000000000000000000000000000000000000000000000000010001',
   'current@receiver.example.invalid'),
  (10002, 'default', 'dmarc-aggregate', 'Current Fictional Receiver',
   'current@receiver.example.invalid', 'seed-current-02', 'example.invalid',
   unixepoch('now', '-2 days'), unixepoch('now', '-1 day'),
   'seed/raw/current-02.xml', 'rfc9990', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day'), 3,
   2048, '5eed000000000000000000000000000000000000000000000000000000010002',
   'current@receiver.example.invalid'),
  (10003, 'default', 'dmarc-aggregate', 'Stopped Fictional Receiver',
   'stopped@receiver.example.invalid', 'seed-stopped-01', 'example.invalid',
   unixepoch('now', '-11 days'), unixepoch('now', '-10 days'),
   'seed/raw/stopped-01.xml', 'rfc9990', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-10 days'), 1,
   2048, '5eed000000000000000000000000000000000000000000000000000000010003',
   'stopped@receiver.example.invalid'),
  (10004, 'default', 'dmarc-aggregate', 'Stopped Fictional Receiver',
   'stopped@receiver.example.invalid', 'seed-stopped-02', 'example.invalid',
   unixepoch('now', '-10 days'), unixepoch('now', '-9 days'),
   'seed/raw/stopped-02.xml', 'rfc9990', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-9 days'), 1,
   2048, '5eed000000000000000000000000000000000000000000000000000000010004',
   'stopped@receiver.example.invalid'),
  (10005, 'default', 'tlsrpt', 'Current Fictional Receiver',
   'current@receiver.example.invalid', 'seed-tls-current', 'example.invalid',
   unixepoch('now', '-1 day'), unixepoch('now'),
   'seed/raw/tls-current.json', 'rfc8460', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour'), 1,
   2048, '5eed000000000000000000000000000000000000000000000000000000010005',
   'current@receiver.example.invalid'),
  (10006, 'default', 'tlsrpt', 'Stopped Fictional Receiver',
   'stopped@receiver.example.invalid', 'seed-tls-stopped', 'example.invalid',
   unixepoch('now', '-12 days'), unixepoch('now', '-11 days'),
   'seed/raw/tls-stopped.json', 'rfc8460', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-11 days'), 0,
   2048, '5eed000000000000000000000000000000000000000000000000000000010006',
   'stopped@receiver.example.invalid')
ON CONFLICT (id) DO UPDATE SET
  reporter_org = excluded.reporter_org,
  reporter_email = excluded.reporter_email,
  external_report_id = excluded.external_report_id,
  period_start = excluded.period_start,
  period_end = excluded.period_end,
  received_at = excluded.received_at,
  record_count = excluded.record_count,
  raw_size = excluded.raw_size,
  sha256 = excluded.sha256,
  authenticity_envelope_from = excluded.authenticity_envelope_from;
SELECT 'report' AS seed_class, changes() AS direct_changes;

-- An old report whose archived bytes retention has already deleted.
INSERT INTO report (
  id, tenant_id, report_type, reporter_org, reporter_email, external_report_id,
  policy_domain, period_start, period_end, r2_key, schema_generation, received_at, record_count,
  raw_size, sha256, authenticity_envelope_from, raw_deleted_at
)
VALUES
  (10007, 'default', 'tlsrpt', 'Stopped Fictional Receiver',
   'stopped@receiver.example.invalid', 'seed-tls-expired', 'example.invalid',
   unixepoch('now', '-13 days'), unixepoch('now', '-12 days'),
   'seed/raw/tls-expired.json', 'rfc8460', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-12 days'), 0,
   2048, '5eed000000000000000000000000000000000000000000000000000000010007',
   'stopped@receiver.example.invalid', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day'))
ON CONFLICT (id) DO UPDATE SET
  period_start = excluded.period_start,
  period_end = excluded.period_end,
  received_at = excluded.received_at,
  raw_deleted_at = excluded.raw_deleted_at;
SELECT 'report' AS seed_class, changes() AS direct_changes;

INSERT INTO source (
  tenant_id, ip, ptr, fcrdns_ok, asn, as_org, provider_key, classification, first_seen, last_seen
)
VALUES
  ('default', '192.0.2.53', 'forwarder.example.invalid', 1, 64553, 'Fictional forwarding network',
   NULL, 'forwarder', datetime('now', '-3 days'), datetime('now', '-1 day')),
  ('default', '192.0.2.54', 'mail.platform.example.invalid', 1, 64554, 'Fictional platform network',
   'microsoft-365', 'transactional', datetime('now', '-3 days'), datetime('now', '-1 day')),
  ('default', '192.0.2.56', 'spoof.example.invalid', 0, 64556, 'Fictional hostile network',
   NULL, 'unknown', datetime('now', '-3 days'), datetime('now', '-1 day'))
ON CONFLICT (tenant_id, ip) DO UPDATE SET
  ptr = excluded.ptr, fcrdns_ok = excluded.fcrdns_ok, asn = excluded.asn, as_org = excluded.as_org,
  provider_key = excluded.provider_key, classification = excluded.classification, last_seen = excluded.last_seen;
SELECT 'source' AS seed_class, changes() AS direct_changes;

INSERT INTO dmarc_row (
  id, tenant_id, report_id, source_ip, count, disposition, dkim_evaluated, spf_evaluated,
  header_from, envelope_from, envelope_to
)
VALUES
  (10101, 'default', 10001, '192.0.2.53', 84, 'none', 'pass', 'fail',
   'billing.example.invalid', 'example.invalid', 'reports.example.invalid'),
  (10102, 'default', 10001, '192.0.2.54', 41, 'none', 'fail', 'fail',
   'portal.example.invalid', 'bounce.example.invalid', 'reports.example.invalid'),
  (10103, 'default', 10002, '192.0.2.54', 19, 'none', 'fail', 'fail',
   'portal.example.invalid', 'bounce.example.invalid', 'reports.example.invalid'),
  (10104, 'default', 10002, '192.0.2.56', 63, 'reject', 'fail', 'fail',
   'example.invalid', 'spoof.example.invalid', 'reports.example.invalid'),
  (10105, 'default', 10003, '192.0.2.53', 12, 'none', 'fail', 'fail',
   'billing.example.invalid', 'example.invalid', 'reports.example.invalid'),
  (10106, 'default', 10004, '192.0.2.56', 37, 'reject', 'fail', 'fail',
   'example.invalid', 'spoof.example.invalid', 'reports.example.invalid')
ON CONFLICT (id) DO UPDATE SET
  report_id = excluded.report_id, source_ip = excluded.source_ip, count = excluded.count,
  disposition = excluded.disposition, dkim_evaluated = excluded.dkim_evaluated,
  spf_evaluated = excluded.spf_evaluated, header_from = excluded.header_from,
  envelope_from = excluded.envelope_from, envelope_to = excluded.envelope_to;
SELECT 'dmarc_row' AS seed_class, changes() AS direct_changes;

WITH seed_rows (tenant_id, dmarc_row_id, domain, selector, result, human_result) AS (VALUES
  ('default', 10101, 'example.invalid', 'seed-arc-2026', 'pass', 'pass'),
  ('default', 10102, 'example.invalid', 'seed-platform-2026', 'fail', 'fail'),
  ('default', 10103, 'example.invalid', 'seed-platform-2026', 'fail', 'fail'),
  ('default', 10104, 'example.invalid', 'seed-spoof-2026', 'fail', 'fail'),
  ('default', 10105, 'example.invalid', 'seed-arc-2026', 'pass', 'pass'),
  ('default', 10106, 'example.invalid', 'seed-spoof-2026', 'fail', 'fail'))
INSERT INTO dmarc_auth_dkim (tenant_id, dmarc_row_id, domain, selector, result, human_result)
SELECT s.tenant_id, s.dmarc_row_id, s.domain, s.selector, s.result, s.human_result
FROM seed_rows s WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_dkim d WHERE d.tenant_id = s.tenant_id
  AND d.dmarc_row_id = s.dmarc_row_id AND d . domain = s . domain AND d.selector = s.selector
);
SELECT 'dmarc_auth_dkim' AS seed_class, changes() AS direct_changes;

WITH seed_rows (tenant_id, dmarc_row_id, domain, scope, result) AS (VALUES
  ('default', 10101, 'example.invalid', 'mfrom', 'fail'),
  ('default', 10102, 'example.invalid', 'mfrom', 'fail'),
  ('default', 10103, 'example.invalid', 'mfrom', 'fail'),
  ('default', 10104, 'example.invalid', 'mfrom', 'fail'),
  ('default', 10105, 'example.invalid', 'mfrom', 'fail'),
  ('default', 10106, 'example.invalid', 'mfrom', 'fail'))
INSERT INTO dmarc_auth_spf (tenant_id, dmarc_row_id, domain, scope, result)
SELECT s.tenant_id, s.dmarc_row_id, s.domain, s.scope, s.result
FROM seed_rows s WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_auth_spf d WHERE d.tenant_id = s.tenant_id
  AND d.dmarc_row_id = s.dmarc_row_id AND d . domain = s . domain AND d.scope = s.scope
);
SELECT 'dmarc_auth_spf' AS seed_class, changes() AS direct_changes;

-- DMARC reason_type is intentionally open text; ARC is retained as evidence,
-- not treated as proof that a message was safe.
INSERT INTO dmarc_override (tenant_id, dmarc_row_id, reason_type, comment)
SELECT 'default', 10101, 'arc', 'SEED-ARC-EVIDENCE: preserved authentication chain marker.'
WHERE NOT EXISTS (
  SELECT 1 FROM dmarc_override WHERE tenant_id = 'default' AND dmarc_row_id = 10101 AND reason_type = 'arc'
);
SELECT 'dmarc_override' AS seed_class, changes() AS direct_changes;

INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak, proposed_decision, decision_conflict)
VALUES
  ('default', 'address:192.0.2.53', 'Fictional benign forwarder', 'ptr-base-domain', 0, 'forwarder', NULL),
  ('default', 'catalogue:microsoft-365', 'Microsoft 365', 'catalogue', 0, NULL, NULL),
  ('default', 'address:192.0.2.56', 'Fictional spoofing cluster', 'unresolved', 0, NULL, NULL)
ON CONFLICT (tenant_id, entity_key) DO NOTHING;
SELECT 'source_entity' AS seed_class, changes() AS direct_changes;

INSERT INTO source_entity_address (tenant_id, source_ip, entity_key)
VALUES
  ('default', '192.0.2.53', 'address:192.0.2.53'),
  ('default', '192.0.2.54', 'catalogue:microsoft-365'),
  ('default', '192.0.2.56', 'address:192.0.2.56')
ON CONFLICT (tenant_id, source_ip) DO UPDATE SET entity_key = excluded.entity_key;
SELECT 'source_entity_address' AS seed_class, changes() AS direct_changes;

INSERT INTO source_entity_decision (tenant_id, entity_key, decision, operator_override, decided_at, decided_by)
VALUES
  ('default', 'address:192.0.2.53', 'forwarder', 1, datetime('now', '-2 days'), 'seed-operator'),
  ('default', 'catalogue:microsoft-365', 'authorized', 1, datetime('now', '-2 days'), 'seed-operator'),
  ('default', 'address:192.0.2.56', 'suspicious', 1, datetime('now', '-2 days'), 'seed-operator')
ON CONFLICT (tenant_id, entity_key) DO NOTHING;
SELECT 'source_entity_decision' AS seed_class, changes() AS direct_changes;

INSERT INTO source_decision (
  tenant_id, source_ip, decision, tags, note, muted_until, forwarding_verdict, decided_at, decided_by
)
VALUES
  ('default', '192.0.2.53', 'third-party', '["seed-forwarder"]', 'SEED-ARC-EVIDENCE', NULL, 'confirmed', datetime('now', '-2 days'), 'seed-operator'),
  ('default', '192.0.2.54', 'approved', '["seed-platform"]', 'SEED-PLATFORM-FAILURE', NULL, NULL, datetime('now', '-2 days'), 'seed-operator'),
  ('default', '192.0.2.56', 'unauthorized', '["seed-spoof"]', 'SEED-SPOOF-CLUSTER', NULL, 'rejected', datetime('now', '-2 days'), 'seed-operator')
ON CONFLICT (tenant_id, source_ip) DO UPDATE SET
  decision = excluded.decision, tags = excluded.tags, note = excluded.note,
  forwarding_verdict = excluded.forwarding_verdict, decided_at = excluded.decided_at,
  decided_by = excluded.decided_by;
SELECT 'source_decision' AS seed_class, changes() AS direct_changes;

INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
VALUES
  ('default', 'seed-snapshot-current', 'example.invalid', datetime('now', '-1 hour'), 'scheduled'),
  ('default', 'seed-snapshot-rotation-old', 'example.invalid', datetime('now', '-400 days'), 'scheduled'),
  ('default', 'seed-snapshot-rotation-new', 'example.invalid', datetime('now', '-380 days'), 'scheduled'),
  ('default', 'seed-snapshot-cname', 'example.invalid', datetime('now', '-1 day'), 'scheduled'),
  ('default', 'seed-snapshot-unavailable', 'unavailable.example.invalid', datetime('now', '-1 hour'), 'scheduled')
ON CONFLICT (tenant_id, id) DO UPDATE SET observed_at = excluded.observed_at;
SELECT 'domain_dns_snapshot' AS seed_class, changes() AS direct_changes;

INSERT INTO domain_dns_snapshot_record (
  tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key, answer_index,
  state, value, preference, error_code
)
VALUES
  ('default', 'seed-snapshot-current', 'dmarc', '_dmarc.example.invalid', 'TXT', '', 0, 'present',
   'v=DMARC1; p=reject; rua=mailto:reports@example.invalid', NULL, NULL),
  ('default', 'seed-snapshot-current', 'spf', 'example.invalid', 'TXT', '', 0, 'present',
   'v=spf1 ip4:192.0.2.54 include:_spf.used.example.invalid include:_spf.unused.example.invalid -all', NULL, NULL),
  ('default', 'seed-snapshot-unavailable', 'dmarc', '_dmarc.unavailable.example.invalid', 'TXT', '', 0, 'unresolved', NULL, NULL, 'dns-error')
ON CONFLICT (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key, answer_index)
DO UPDATE SET state = excluded.state, value = excluded.value, error_code = excluded.error_code;
SELECT 'domain_dns_snapshot_record' AS seed_class, changes() AS direct_changes;

INSERT INTO dkim_key_observation (
  tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state, answer_count,
  key_fingerprint, cname_target
)
VALUES
  ('default', 'seed-snapshot-rotation-old', 'example.invalid', 'seed-rotate',
   'seed-rotate._domainkey.example.invalid', datetime('now', '-400 days'), 'present', 1,
   'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', NULL),
  ('default', 'seed-snapshot-rotation-new', 'example.invalid', 'seed-rotate',
   'seed-rotate._domainkey.example.invalid', datetime('now', '-380 days'), 'present', 1,
   'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', NULL),
  ('default', 'seed-snapshot-cname', 'example.invalid', 'seed-managed',
   'seed-managed._domainkey.example.invalid', datetime('now', '-1 day'), 'present', 0, NULL,
   'selector.provider.example.invalid')
ON CONFLICT (tenant_id, snapshot_id, selector) DO NOTHING;
SELECT 'dkim_key_observation' AS seed_class, changes() AS direct_changes;

INSERT INTO mta_sts_policy_version (
  id, tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at
)
VALUES
  (10201, 'default', 'example.invalid', 'SeedTestingA', 'testing', '["mx-a.example.invalid"]', 86400,
   'version: STSv1' || char(13, 10) || 'mode: testing' || char(13, 10) ||
   'mx: mx-a.example.invalid' || char(13, 10) || 'max_age: 86400' || char(13, 10),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-12 days'),
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-12 days')),
  (10202, 'default', 'example.invalid', 'SeedTestingB', 'testing', '["mx-b.example.invalid"]', 86400,
   'version: STSv1' || char(13, 10) || 'mode: testing' || char(13, 10) ||
   'mx: mx-b.example.invalid' || char(13, 10) || 'max_age: 86400' || char(13, 10),
   -- The product reads a current policy whose history row was published at another time as
   -- corrupt, and 'now' can move a second between statements: copy the current row's time.
   strftime('%Y-%m-%dT%H:%M:%SZ', 'now', '-3 days'),
   (SELECT published_at FROM mta_sts_policy
    WHERE tenant_id = 'default' AND domain = 'example.invalid' AND policy_id = 'SeedTestingB'))
ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, mx_patterns = excluded.mx_patterns,
  max_age = excluded.max_age, body = excluded.body, published_at = excluded.published_at;
SELECT 'mta_sts_policy_version' AS seed_class, changes() AS direct_changes;

INSERT INTO tlsrpt_policy (
  id, tenant_id, report_id, policy_type, policy_domain, mx_host, success_count, failure_count
)
VALUES
  (10301, 'default', 10005, 'sts', 'example.invalid', 'mx-b.example.invalid', 128, 5),
  (10302, 'default', 10006, 'sts', 'example.invalid', 'mx-a.example.invalid', 12, 1)
ON CONFLICT (id) DO UPDATE SET report_id = excluded.report_id, mx_host = excluded.mx_host,
  success_count = excluded.success_count, failure_count = excluded.failure_count;
SELECT 'tlsrpt_policy' AS seed_class, changes() AS direct_changes;

WITH seed_rows (
  tenant_id, tlsrpt_policy_id, result_type, sending_mta_ip, receiving_mx_hostname, receiving_mx_helo,
  receiving_ip, failed_session_count, additional_information, failure_reason_code
) AS (VALUES
  ('default', 10301, 'sts-policy-fetch-error', '192.0.2.70', 'mx-b.example.invalid',
   'helo.sender.example.invalid', '192.0.2.71', 3, 'SEED-TLS-POLICY-VERSION-B', 'seed-policy'),
  ('default', 10301, 'starttls-not-supported', '192.0.2.70', 'mx-b.example.invalid',
   'helo.sender.example.invalid', '192.0.2.71', 2, 'SEED-TLS-DELIVERY-PATH', 'seed-delivery'))
INSERT INTO tlsrpt_failure (
  tenant_id, tlsrpt_policy_id, result_type, sending_mta_ip, receiving_mx_hostname, receiving_mx_helo,
  receiving_ip, failed_session_count, additional_information, failure_reason_code
)
SELECT s.tenant_id, s.tlsrpt_policy_id, s.result_type, s.sending_mta_ip, s.receiving_mx_hostname,
  s.receiving_mx_helo, s.receiving_ip, s.failed_session_count, s.additional_information,
  s.failure_reason_code
FROM seed_rows s WHERE NOT EXISTS (
  SELECT 1 FROM tlsrpt_failure f WHERE f.tenant_id = s.tenant_id
  AND f.tlsrpt_policy_id = s.tlsrpt_policy_id AND f.result_type = s.result_type
);
SELECT 'tlsrpt_failure' AS seed_class, changes() AS direct_changes;

INSERT INTO subdomain_observation (
  tenant_id, policy_domain, subdomain, provenance, first_observed_at, last_observed_at
)
VALUES
  ('default', 'example.invalid', 'billing.example.invalid', 'certificate-transparency', datetime('now', '-20 days'), datetime('now', '-1 day')),
  ('default', 'example.invalid', 'portal.example.invalid', 'certificate-transparency', datetime('now', '-15 days'), datetime('now', '-1 day')),
  ('default', 'uncovered.invalid', 'orphan.uncovered.invalid', 'certificate-transparency', datetime('now', '-5 days'), datetime('now', '-1 day'))
ON CONFLICT (tenant_id, policy_domain, subdomain, provenance) DO UPDATE SET
  first_observed_at = excluded.first_observed_at, last_observed_at = excluded.last_observed_at;
SELECT 'subdomain_observation' AS seed_class, changes() AS direct_changes;

INSERT INTO registration_state (
  tenant_id, domain, observed_at, expires_at, lock_codes_json, nameservers_json, registrant_handle,
  delegation_signed, rdap_url, changed_fields_json
)
VALUES
  ('default', 'example.invalid', datetime('now', '-1 hour'), '2030-01-01T00:00:00.000Z',
   '["clientTransferProhibited","clientUpdateProhibited"]', '["ns1.example.invalid","ns2.example.invalid"]',
   'FICTIONAL-REGISTRANT', 1, 'https://rdap.example.invalid/domain/example.invalid', '["nameservers"]'),
  ('default', 'archive.example.invalid', datetime('now', '-1 hour'), '2031-01-01T00:00:00.000Z',
   '["clientTransferProhibited"]', '["ns1.example.invalid"]', 'FICTIONAL-ARCHIVE', 0,
   'https://rdap.example.invalid/domain/archive.example.invalid', '["initial-observation"]')
ON CONFLICT (tenant_id, domain) DO UPDATE SET observed_at = excluded.observed_at,
  expires_at = excluded.expires_at, lock_codes_json = excluded.lock_codes_json,
  nameservers_json = excluded.nameservers_json, registrant_handle = excluded.registrant_handle,
  delegation_signed = excluded.delegation_signed, rdap_url = excluded.rdap_url,
  changed_fields_json = excluded.changed_fields_json;
SELECT 'registration_state' AS seed_class, changes() AS direct_changes;

INSERT INTO dependency_state (
  tenant_id, policy_domain, dependency_kind, dependency, status, previous_status, detail, checked_at, state_changed_at
)
VALUES
  ('default', 'example.invalid', 'spf-include', '_spf.used.example.invalid', 'healthy', NULL,
   'SEED-DEPENDENCY-HEALTHY', datetime('now', '-1 hour'), datetime('now', '-1 hour')),
  ('default', 'example.invalid', 'spf-include', '_spf.unused.example.invalid', 'hard-failure', 'healthy',
   'SEED-DEPENDENCY-HARD-FAILURE', datetime('now', '-1 hour'), datetime('now', '-1 hour'))
ON CONFLICT (tenant_id, policy_domain, dependency_kind, dependency) DO UPDATE SET
  status = excluded.status, previous_status = excluded.previous_status, detail = excluded.detail,
  checked_at = excluded.checked_at, state_changed_at = excluded.state_changed_at;
SELECT 'dependency_state' AS seed_class, changes() AS direct_changes;

INSERT INTO lockdown_state (
  tenant_id, policy_domain, status, previous_status, checked_at, state_changed_at, observed_message_count, records_json
)
VALUES
  ('default', 'archive.example.invalid', 'locked', NULL, datetime('now', '-1 hour'), datetime('now', '-1 hour'), 0,
   '[{"kind":"mx-null","status":"matching","observed":["0 ."]},{"kind":"spf","status":"matching","observed":["v=spf1 -all"]},{"kind":"dmarc","status":"matching","observed":["v=DMARC1; p=reject"]}]')
ON CONFLICT (tenant_id, policy_domain) DO UPDATE SET status = excluded.status,
  checked_at = excluded.checked_at, state_changed_at = excluded.state_changed_at,
  observed_message_count = excluded.observed_message_count, records_json = excluded.records_json;
SELECT 'lockdown_state' AS seed_class, changes() AS direct_changes;

INSERT INTO spoof_incident (
  tenant_id, incident_id, source_ip, source_network, status, opened_at, last_observed_at, resolution, updated_at, updated_by
)
VALUES
  ('default', 'seed-spoof-burst', '192.0.2.56', '192.0.2.0/24', 'investigating',
   datetime('now', '-2 days'), datetime('now', '-1 day'), NULL, datetime('now', '-1 day'), 'seed-processor')
ON CONFLICT (tenant_id, incident_id) DO UPDATE SET status = excluded.status,
  last_observed_at = excluded.last_observed_at, updated_at = excluded.updated_at;
SELECT 'spoof_incident' AS seed_class, changes() AS direct_changes;

INSERT INTO spoof_incident_evidence (
  tenant_id, incident_id, observation_key, report_id, source_ip, source_network, observed_at, volume,
  verdict, verdict_quality, policy_domain, recipient_domain, reporter_org, report_period_start, report_period_end
)
VALUES
  ('default', 'seed-spoof-burst', 'seed-spoof-observation-01', 10004, '192.0.2.56', '192.0.2.0/24',
   datetime('now', '-1 day'), 63, 'fail', 'observed', 'example.invalid', 'receiver.example.invalid',
   'Stopped Fictional Receiver', datetime('now', '-2 days'), datetime('now', '-1 day')),
  ('default', 'seed-spoof-burst', 'seed-spoof-observation-02', 10006, '192.0.2.56', '192.0.2.0/24',
   datetime('now', '-1 day', '+1 hour'), 37, 'fail', 'observed', 'example.invalid', 'receiver.example.invalid',
   'Stopped Fictional Receiver', datetime('now', '-2 days'), datetime('now', '-1 day'))
ON CONFLICT (tenant_id, observation_key) DO NOTHING;
SELECT 'spoof_incident_evidence' AS seed_class, changes() AS direct_changes;

INSERT INTO spoof_incident_timeline (tenant_id, incident_id, event_id, event_kind, occurred_at, actor, detail)
VALUES
  ('default', 'seed-spoof-burst', 'seed-spoof-opened', 'opened', datetime('now', '-2 days'), 'seed-processor', 'SEED-SPOOF-BURST opened.'),
  ('default', 'seed-spoof-burst', 'seed-spoof-clustered', 'observation', datetime('now', '-1 day'), 'seed-processor', 'SEED-SPOOF-BURST clustered evidence.')
ON CONFLICT (tenant_id, incident_id, event_id) DO NOTHING;
SELECT 'spoof_incident_timeline' AS seed_class, changes() AS direct_changes;
