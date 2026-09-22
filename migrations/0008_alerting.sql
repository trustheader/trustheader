ALTER TABLE alert_event ADD COLUMN delivery_state TEXT;

CREATE TABLE alert_channel (
  tenant_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  target TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_attempt_at TEXT,
  last_outcome TEXT,
  PRIMARY KEY (tenant_id, channel_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (kind IN ('webhook', 'email', 'slack', 'teams')),
  CHECK (enabled IN (0, 1)),
  CHECK (
    last_outcome IS NULL OR
    last_outcome IN ('delivered', 'retryable-failure', 'permanent-failure')
  )
);

CREATE TABLE alert_digest (
  tenant_id TEXT NOT NULL,
  digest_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (tenant_id, digest_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (state IN ('pending', 'delivered', 'failed'))
);

CREATE TABLE alert_digest_member (
  tenant_id TEXT NOT NULL,
  digest_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, digest_id, event_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, digest_id)
    REFERENCES alert_digest (tenant_id, digest_id),
  FOREIGN KEY (tenant_id, event_id)
    REFERENCES alert_event (tenant_id, id)
);

CREATE TABLE alert_delivery_attempt (
  tenant_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  event_id INTEGER,
  digest_id TEXT,
  channel_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  at TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status_code INTEGER,
  detail TEXT,
  PRIMARY KEY (tenant_id, attempt_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, event_id)
    REFERENCES alert_event (tenant_id, id),
  FOREIGN KEY (tenant_id, digest_id)
    REFERENCES alert_digest (tenant_id, digest_id),
  CHECK ((event_id IS NULL) <> (digest_id IS NULL)),
  CHECK (attempt_number BETWEEN 1 AND 3),
  CHECK (
    outcome IN ('delivered', 'retryable-failure', 'permanent-failure')
  ),
  CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599)
);

CREATE INDEX alert_event_by_tenant_delivery_state_created_at
  ON alert_event (tenant_id, delivery_state, created_at DESC);

CREATE INDEX alert_digest_by_tenant_state_period_end
  ON alert_digest (tenant_id, state, period_end DESC);

CREATE INDEX alert_delivery_attempt_by_tenant_event_at
  ON alert_delivery_attempt (tenant_id, event_id, at);

CREATE INDEX alert_delivery_attempt_by_tenant_digest_at
  ON alert_delivery_attempt (tenant_id, digest_id, at);

INSERT INTO alert_rule
  (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
SELECT
  'default',
  'new-sender',
  '{"configVersion":1,"delivery":"digest","scope":"all","channelIds":[],"threshold":5,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"suppressions":[],"parameters":{"severity":"warn"}}',
  1,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule
  WHERE tenant_id = 'default' AND rule_type = 'new-sender'
);

INSERT INTO alert_rule
  (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
SELECT
  'default',
  'compliance-posture-regression',
  '{"configVersion":1,"delivery":"immediate","scope":"all","channelIds":[],"threshold":10,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"suppressions":[],"parameters":{"severity":"critical"}}',
  1,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule
  WHERE tenant_id = 'default' AND rule_type = 'compliance-posture-regression'
);

INSERT INTO alert_rule
  (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
SELECT
  'default',
  'dns-drift-policy-downgrade',
  '{"configVersion":1,"delivery":"immediate","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"suppressions":[],"parameters":{"severity":"critical"}}',
  1,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule
  WHERE tenant_id = 'default' AND rule_type = 'dns-drift-policy-downgrade'
);

INSERT INTO alert_rule
  (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
SELECT
  'default',
  'failure-spike-delivery-health',
  '{"configVersion":1,"delivery":"digest","scope":"all","channelIds":[],"threshold":10,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"suppressions":[],"parameters":{"severity":"warn"}}',
  1,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule
  WHERE tenant_id = 'default' AND rule_type = 'failure-spike-delivery-health'
);

INSERT INTO alert_rule
  (tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
SELECT
  'default',
  'ingest-pipeline-health',
  '{"configVersion":1,"delivery":"immediate","scope":"all","channelIds":[],"threshold":1,"evaluationIntervalSeconds":3600,"dedupeWindowSeconds":86400,"suppressions":[],"parameters":{"severity":"critical"}}',
  1,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
WHERE NOT EXISTS (
  SELECT 1 FROM alert_rule
  WHERE tenant_id = 'default' AND rule_type = 'ingest-pipeline-health'
);
