ALTER TABLE monitored_domain
ADD COLUMN report_expectation_started_at TEXT;

UPDATE monitored_domain
SET report_expectation_started_at = added_at
WHERE report_expectation_started_at IS NULL;

ALTER TABLE alert_rule
ADD COLUMN subject_domain TEXT;

CREATE UNIQUE INDEX alert_rule_by_tenant_type_subject
ON alert_rule (tenant_id, rule_type, subject_domain)
WHERE subject_domain IS NOT NULL;

INSERT INTO alert_rule (
  tenant_id,
  rule_type,
  subject_domain,
  config_json,
  is_enabled,
  created_at,
  updated_at
)
SELECT
  domain.tenant_id,
  'no-report',
  domain.domain,
  json_object(
    'configVersion', 1,
    'delivery', 'digest',
    'scope', json_array(domain.domain),
    'channelIds', json_array(),
    'threshold', 1,
    'evaluationIntervalSeconds', 3600,
    'dedupeWindowSeconds', 86400,
    'baselineWindowDays', NULL,
    'comparisonWindowDays', NULL,
    'suppressions', json_array(),
    'parameters', json_object(
      'severity', 'warn',
      'expectedReportIntervalSeconds', 86400
    )
  ),
  0,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM monitored_domain AS domain
WHERE NOT EXISTS (
  SELECT 1
  FROM alert_rule AS rule
  WHERE rule.tenant_id = domain.tenant_id
    AND rule.rule_type = 'no-report'
    AND rule.subject_domain = domain.domain
);
