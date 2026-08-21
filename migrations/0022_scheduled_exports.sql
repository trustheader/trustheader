-- Durable scheduled-export cadence, execution and artifact metadata.
-- Payload bytes are stored in R2; this migration stores only their D1 identity.

CREATE TABLE IF NOT EXISTS export_schedule (
  tenant_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('policy-domain', 'all-domains')),
  policy_domain TEXT,
  cadence_unit TEXT NOT NULL CHECK (cadence_unit IN ('day', 'week', 'month')),
  cadence_interval INTEGER NOT NULL CHECK (
    (cadence_unit = 'day' AND cadence_interval BETWEEN 1 AND 31)
    OR (cadence_unit IN ('week', 'month') AND cadence_interval BETWEEN 1 AND 12)
  ),
  at_utc TEXT NOT NULL,
  weekday INTEGER,
  day_of_month INTEGER,
  anchor_at TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  last_completed_period_end TEXT,
  email_channel_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, schedule_id),
  UNIQUE (tenant_id, schedule_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (
    (scope_kind = 'all-domains' AND policy_domain IS NULL)
    OR (scope_kind = 'policy-domain' AND policy_domain IS NOT NULL)
  ),
  CHECK (
    (cadence_unit = 'day' AND weekday IS NULL AND day_of_month IS NULL)
    OR (
      cadence_unit = 'week'
      AND weekday IS NOT NULL
      AND weekday BETWEEN 0 AND 6
      AND day_of_month IS NULL
    )
    OR (
      cadence_unit = 'month'
      AND weekday IS NULL
      AND day_of_month IS NOT NULL
      AND day_of_month BETWEEN 1 AND 28
    )
  )
);

CREATE INDEX IF NOT EXISTS export_schedule_by_tenant_enabled_anchor
  ON export_schedule (tenant_id, enabled, anchor_at, schedule_id);

CREATE TABLE IF NOT EXISTS export_run (
  tenant_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  period_key TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'failed')),
  claimed_at TEXT NOT NULL,
  completed_at TEXT,
  failed_at TEXT,
  failure_detail TEXT,
  PRIMARY KEY (tenant_id, schedule_id, period_key),
  FOREIGN KEY (tenant_id, schedule_id)
    REFERENCES export_schedule (tenant_id, schedule_id)
);

CREATE INDEX IF NOT EXISTS export_run_by_tenant_state_claimed
  ON export_run (tenant_id, state, claimed_at);

CREATE INDEX IF NOT EXISTS export_run_by_tenant_schedule_period_end
  ON export_run (tenant_id, schedule_id, period_end DESC, period_key DESC);

CREATE TABLE IF NOT EXISTS export_artifact (
  tenant_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  period_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('technical', 'stakeholder', 'csv', 'json')),
  r2_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_length INTEGER CHECK (byte_length IS NULL OR byte_length >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, artifact_id),
  UNIQUE (tenant_id, schedule_id, period_key, kind),
  UNIQUE (tenant_id, r2_key),
  FOREIGN KEY (tenant_id, schedule_id, period_key)
    REFERENCES export_run (tenant_id, schedule_id, period_key)
);

CREATE INDEX IF NOT EXISTS export_artifact_by_tenant_schedule_period
  ON export_artifact (tenant_id, schedule_id, period_key, created_at, kind);

CREATE INDEX IF NOT EXISTS export_artifact_by_tenant_schedule_created
  ON export_artifact (tenant_id, schedule_id, created_at DESC, artifact_id DESC);
