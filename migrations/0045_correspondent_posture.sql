PRAGMA foreign_keys = ON;

CREATE TABLE correspondent_posture (
  tenant_id TEXT NOT NULL,
  correspondent_domain TEXT NOT NULL,
  assessed_at TEXT NOT NULL,
  dmarc_record_validity TEXT NOT NULL CHECK (dmarc_record_validity IN (
    'valid', 'absent', 'malformed', 'unavailable'
  )),
  dmarc_policy_strength TEXT NOT NULL CHECK (dmarc_policy_strength IN (
    'none', 'quarantine', 'reject', 'unavailable'
  )),
  mta_sts_state TEXT NOT NULL CHECK (mta_sts_state IN (
    'enforced', 'testing', 'none', 'absent', 'malformed', 'unavailable'
  )),
  score INTEGER,
  previous_score INTEGER,
  regression_detected INTEGER NOT NULL CHECK (regression_detected IN (0, 1)),
  PRIMARY KEY (tenant_id, correspondent_domain),
  FOREIGN KEY (tenant_id, correspondent_domain)
    REFERENCES correspondent (tenant_id, sender_domain)
    ON DELETE CASCADE,
  CHECK (score IS NULL OR score BETWEEN 0 AND 100),
  CHECK (previous_score IS NULL OR previous_score BETWEEN 0 AND 100)
) WITHOUT ROWID;

CREATE INDEX correspondent_posture_by_tenant_assessed
  ON correspondent_posture (tenant_id, assessed_at DESC, correspondent_domain);

CREATE TABLE correspondent_assessment_budget (
  tenant_id TEXT NOT NULL,
  budget_date TEXT NOT NULL,
  assessments_used INTEGER NOT NULL CHECK (assessments_used >= 0),
  PRIMARY KEY (tenant_id, budget_date),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE UNIQUE INDEX alert_rule_wave27_tenant_type
  ON alert_rule (tenant_id, rule_type)
  WHERE subject_domain IS NULL AND rule_type IN (
    'correspondent-posture-regression',
    'lookalike-correspondent-observed',
    'first-contact-surge'
  );

INSERT INTO alert_rule (
  tenant_id, rule_type, subject_domain, config_json,
  is_enabled, created_at, updated_at
)
SELECT
  domain.tenant_id,
  'inbound-spoof-observed',
  domain.domain,
  json_object(
    'configVersion', 1,
    'delivery', 'immediate',
    'scope', json_array(domain.domain),
    'channelIds', json_array(),
    'threshold', 1,
    'evaluationIntervalSeconds', 3600,
    'dedupeWindowSeconds', 86400,
    'baselineWindowDays', NULL,
    'comparisonWindowDays', NULL,
    'suppressions', json_array(),
    'parameters', json_object('severity', 'critical')
  ),
  0,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM monitored_domain AS domain
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule AS existing
  WHERE existing.tenant_id = domain.tenant_id
    AND existing.rule_type = 'inbound-spoof-observed'
    AND existing.subject_domain = domain.domain
);

WITH definitions(rule_type, delivery, threshold, severity) AS (
  VALUES
    ('correspondent-posture-regression', 'immediate', 10, 'critical'),
    ('lookalike-correspondent-observed', 'digest', 1, 'warn'),
    ('first-contact-surge', 'digest', 5, 'warn')
)
INSERT INTO alert_rule (
  tenant_id, rule_type, subject_domain, config_json,
  is_enabled, created_at, updated_at
)
SELECT
  tenant.tenant_id,
  definitions.rule_type,
  NULL,
  json_object(
    'configVersion', 1,
    'delivery', definitions.delivery,
    'scope', 'all',
    'channelIds', json_array(),
    'threshold', definitions.threshold,
    'evaluationIntervalSeconds', 3600,
    'dedupeWindowSeconds', 86400,
    'baselineWindowDays', NULL,
    'comparisonWindowDays', NULL,
    'suppressions', json_array(),
    'parameters', json_object('severity', definitions.severity)
  ),
  0,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM (SELECT DISTINCT tenant_id FROM monitored_domain) AS tenant
CROSS JOIN definitions
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule AS existing
  WHERE existing.tenant_id = tenant.tenant_id
    AND existing.rule_type = definitions.rule_type
    AND existing.subject_domain IS NULL
);
