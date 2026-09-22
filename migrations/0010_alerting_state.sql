-- Persist alert claims and evaluation cadence, make tenant-wide events honest,
-- and bind each digest to the channel membership snapshotted at enrolment.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE alert_event_replacement (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  alert_rule_id INTEGER NOT NULL,
  domain TEXT,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  event_key TEXT,
  delivery_state TEXT,
  claim_token TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, alert_rule_id) REFERENCES alert_rule (tenant_id, id)
);

INSERT INTO alert_event_replacement (
  id, tenant_id, alert_rule_id, domain, event_type, severity, detail,
  created_at, delivered_at, event_key, delivery_state, claim_token
)
SELECT
  id, tenant_id, alert_rule_id, domain, event_type, severity, detail,
  created_at, delivered_at, event_key, delivery_state, NULL
FROM alert_event;

DROP TABLE alert_event;
ALTER TABLE alert_event_replacement RENAME TO alert_event;

CREATE INDEX alert_event_by_tenant_domain_created_at
  ON alert_event (tenant_id, domain, created_at DESC);
CREATE INDEX alert_event_by_tenant_rule
  ON alert_event (tenant_id, alert_rule_id);
CREATE INDEX alert_event_by_tenant_key_created_at
  ON alert_event (tenant_id, event_key, created_at DESC);
CREATE INDEX alert_event_by_tenant_delivery_state_created_at
  ON alert_event (tenant_id, delivery_state, created_at DESC);

CREATE TABLE alert_rule_evaluation (
  tenant_id TEXT NOT NULL,
  alert_rule_id INTEGER NOT NULL,
  domain TEXT NOT NULL,
  last_evaluated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, alert_rule_id, domain),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, alert_rule_id) REFERENCES alert_rule (tenant_id, id)
);

CREATE INDEX alert_rule_evaluation_by_tenant_last_evaluated_at
  ON alert_rule_evaluation (tenant_id, last_evaluated_at);

-- Production had no digest or member rows before this migration. Rebuilding
-- makes the new public channelId invariant non-null without fabricating a
-- channel for an unexpected legacy row: any such row makes the copy fail and
-- stops the migration visibly.
CREATE TABLE alert_digest_replacement (
  tenant_id TEXT NOT NULL,
  digest_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  state TEXT NOT NULL,
  PRIMARY KEY (tenant_id, digest_id),
  UNIQUE (tenant_id, digest_id, channel_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (state IN ('pending', 'delivered', 'failed'))
);

INSERT INTO alert_digest_replacement (
  tenant_id, digest_id, channel_id, period_start, period_end, state
)
SELECT tenant_id, digest_id, NULL, period_start, period_end, state
FROM alert_digest;

DROP TABLE alert_digest;
ALTER TABLE alert_digest_replacement RENAME TO alert_digest;

CREATE INDEX alert_digest_by_tenant_state_period_end
  ON alert_digest (tenant_id, state, period_end DESC);
CREATE INDEX alert_digest_by_tenant_channel_period
  ON alert_digest (tenant_id, channel_id, period_start, period_end);

CREATE TABLE alert_digest_member_replacement (
  tenant_id TEXT NOT NULL,
  digest_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  channel_id TEXT NOT NULL,
  PRIMARY KEY (tenant_id, digest_id, event_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, digest_id, channel_id)
    REFERENCES alert_digest (tenant_id, digest_id, channel_id),
  FOREIGN KEY (tenant_id, event_id)
    REFERENCES alert_event (tenant_id, id)
);

INSERT INTO alert_digest_member_replacement (
  tenant_id, digest_id, event_id, channel_id
)
SELECT tenant_id, digest_id, event_id, NULL
FROM alert_digest_member;

DROP TABLE alert_digest_member;
ALTER TABLE alert_digest_member_replacement RENAME TO alert_digest_member;

CREATE INDEX alert_digest_member_by_tenant_channel
  ON alert_digest_member (tenant_id, channel_id, digest_id, event_id);

-- A channel test has neither a real event nor a digest. Rebuild the attempt
-- table so both nullable parents are permitted only for that frozen case;
-- both non-null remains invalid.
CREATE TABLE alert_delivery_attempt_replacement (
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
  CHECK (event_id IS NULL OR digest_id IS NULL),
  CHECK (attempt_number BETWEEN 1 AND 3),
  CHECK (
    outcome IN ('delivered', 'retryable-failure', 'permanent-failure')
  ),
  CHECK (status_code IS NULL OR status_code BETWEEN 100 AND 599)
);

INSERT INTO alert_delivery_attempt_replacement (
  tenant_id, attempt_id, event_id, digest_id, channel_id, attempt_number,
  at, outcome, status_code, detail
)
SELECT
  tenant_id, attempt_id, event_id, digest_id, channel_id, attempt_number,
  at, outcome, status_code, detail
FROM alert_delivery_attempt;

DROP TABLE alert_delivery_attempt;
ALTER TABLE alert_delivery_attempt_replacement RENAME TO alert_delivery_attempt;

CREATE INDEX alert_delivery_attempt_by_tenant_event_at
  ON alert_delivery_attempt (tenant_id, event_id, at);
CREATE INDEX alert_delivery_attempt_by_tenant_digest_at
  ON alert_delivery_attempt (tenant_id, digest_id, at);
