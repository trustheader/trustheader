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
