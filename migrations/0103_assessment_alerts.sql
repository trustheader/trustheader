-- Retain only validated MX host and leaf expiry pairs alongside their assessment.
ALTER TABLE assessment_run ADD COLUMN mx_expiries TEXT
  CHECK (mx_expiries IS NULL OR json_valid(mx_expiries));

WITH rules(rule_type) AS (
  VALUES ('dkim-selector-health'), ('mx-tls-expiry'), ('spf-budget-exhausted')
)
INSERT INTO alert_rule (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
SELECT d.tenant_id, r.rule_type, d."domain",
  json_object('configVersion', 1, 'delivery', 'immediate', 'scope', json_array(d."domain"),
    'channelIds', json_array(), 'threshold', 1, 'evaluationIntervalSeconds', 86400,
    'dedupeWindowSeconds', 86400, 'baselineWindowDays', NULL, 'comparisonWindowDays', NULL,
    'suppressions', json_array(), 'parameters', json_object('severity', 'warn')),
  0, d.added_at, d.added_at
FROM monitored_domain d CROSS JOIN rules r
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule a WHERE a.tenant_id = d.tenant_id
    AND a.subject_domain = d."domain" AND a.rule_type = r.rule_type
);

CREATE UNIQUE INDEX alert_rule_reply_mismatch ON alert_rule(tenant_id)
  WHERE rule_type = 'reply-to-mismatch' AND subject_domain IS NULL;

INSERT INTO alert_rule (tenant_id, rule_type, subject_domain, config_json, is_enabled, created_at, updated_at)
SELECT tenant_id, 'reply-to-mismatch', NULL,
  json_object('configVersion', 1, 'delivery', 'immediate', 'scope', 'all',
    'channelIds', json_array(), 'threshold', 1, 'evaluationIntervalSeconds', 3600,
    'dedupeWindowSeconds', 86400, 'baselineWindowDays', NULL, 'comparisonWindowDays', NULL,
    'suppressions', json_array(), 'parameters', json_object('severity', 'warn')),
  0, created_at, created_at
FROM tenant t WHERE EXISTS (SELECT 1 FROM monitored_domain d WHERE d.tenant_id = t.tenant_id)
AND NOT EXISTS (
  SELECT 1 FROM alert_rule a WHERE a.tenant_id = t.tenant_id
    AND a.subject_domain IS NULL AND a.rule_type = 'reply-to-mismatch'
);
