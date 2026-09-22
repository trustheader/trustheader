-- Freeze the Wave 9 address, report-authenticity and alert-delivery seams.
-- Rebuilds are required where SQLite cannot alter nullability or CHECK clauses.
PRAGMA defer_foreign_keys = ON;

-- Production was verified empty before construction. An unexpected digest or
-- member must stop the migration instead of having a lifecycle invented for it.
CREATE TABLE migration_0012_empty_guard (
  tenant_id TEXT NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count = 0)
);
INSERT INTO migration_0012_empty_guard
SELECT 'migration', COUNT(*) FROM alert_digest;
INSERT INTO migration_0012_empty_guard
SELECT 'migration', COUNT(*) FROM alert_digest_member;
DROP TABLE migration_0012_empty_guard;

CREATE TABLE ingest_address (
  tenant_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  ingest_mode TEXT NOT NULL,
  address_kind TEXT NOT NULL,
  address_key TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (
    tenant_id, policy_domain, address_kind, address_key
  ),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (ingest_mode IN ('central', 'per-zone')),
  CHECK (address_kind IN ('central-token', 'per-zone-domain')),
  CHECK (state IN ('active', 'inactive', 'removed')),
  CHECK (
    (
      address_kind = 'central-token' AND
      ingest_mode = 'central' AND
      length(address_key) = 48 AND
      address_key = lower(address_key) AND
      address_key NOT GLOB '*[^0-9a-f]*'
    ) OR
    (
      address_kind = 'per-zone-domain' AND
      ingest_mode = 'per-zone' AND
      address_key = policy_domain
    )
  )
) WITHOUT ROWID;

-- The legacy table predates an is_active CHECK. Do not turn an unexpected
-- value into a lifecycle state during backfill.
CREATE TABLE migration_0012_monitored_domain_guard (
  tenant_id TEXT NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count = 0)
);
INSERT INTO migration_0012_monitored_domain_guard
SELECT 'migration', COUNT(*)
FROM monitored_domain
WHERE is_active NOT IN (0, 1);
DROP TABLE migration_0012_monitored_domain_guard;

CREATE UNIQUE INDEX ingest_address_active_central_token
  ON ingest_address (address_key)
  WHERE state = 'active' AND address_kind = 'central-token';
CREATE UNIQUE INDEX ingest_address_active_per_zone_domain
  ON ingest_address (address_key)
  WHERE state = 'active' AND address_kind = 'per-zone-domain';
CREATE INDEX ingest_address_by_tenant_domain_state
  ON ingest_address (tenant_id, policy_domain, state);

INSERT INTO ingest_address (
  tenant_id, policy_domain, ingest_mode, address_kind, address_key,
  state, created_at, updated_at
)
SELECT
  tenant_id,
  domain,
  ingest_mode,
  CASE ingest_mode
    WHEN 'central' THEN 'central-token'
    WHEN 'per-zone' THEN 'per-zone-domain'
  END,
  CASE ingest_mode
    WHEN 'central' THEN report_token
    WHEN 'per-zone' THEN domain
  END,
  CASE is_active WHEN 1 THEN 'active' ELSE 'inactive' END,
  added_at,
  added_at
FROM monitored_domain;

CREATE TABLE domain_change (
  tenant_id TEXT NOT NULL,
  change_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  at TEXT NOT NULL,
  source TEXT NOT NULL,
  action TEXT NOT NULL,
  record_name TEXT NOT NULL,
  record_type TEXT NOT NULL,
  previous_value TEXT,
  new_value TEXT,
  actor TEXT,
  PRIMARY KEY (tenant_id, change_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (source IN ('operator', 'platform-reconciliation')),
  CHECK (action IN ('publish', 'update', 'withdraw')),
  CHECK (length(record_name) > 0),
  CHECK (length(record_type) > 0),
  CHECK (
    (action = 'publish' AND previous_value IS NULL AND new_value IS NOT NULL) OR
    (action = 'update' AND previous_value IS NOT NULL AND new_value IS NOT NULL) OR
    (action = 'withdraw' AND previous_value IS NOT NULL AND new_value IS NULL)
  ),
  CHECK (
    (source = 'operator' AND actor IS NOT NULL) OR
    (source = 'platform-reconciliation' AND actor IS NULL)
  )
) WITHOUT ROWID;

CREATE INDEX domain_change_by_tenant_record_at
  ON domain_change (tenant_id, domain, record_name, at);

CREATE TABLE dkim_selector_provenance (
  tenant_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  selector TEXT NOT NULL,
  discovered_by TEXT NOT NULL,
  first_recorded_at TEXT NOT NULL,
  note TEXT,
  PRIMARY KEY (tenant_id, policy_domain, selector),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (
    discovered_by IN ('catalogue', 'observed-in-report', 'operator')
  ),
  CHECK (length(selector) > 0)
) WITHOUT ROWID;

CREATE INDEX dkim_selector_provenance_by_tenant_source
  ON dkim_selector_provenance (
    tenant_id, policy_domain, discovered_by, first_recorded_at
  );

ALTER TABLE report ADD COLUMN authenticity_provenance_source TEXT
  CHECK (
    authenticity_provenance_source IS NULL OR
    authenticity_provenance_source IN (
      'email-routing-activity', 'operator-upload'
    )
  );
ALTER TABLE report ADD COLUMN authenticity_provenance_observed_at TEXT;
ALTER TABLE report ADD COLUMN authenticity_source_event_id TEXT;
ALTER TABLE report ADD COLUMN authenticity_confidence_score INTEGER
  CHECK (
    authenticity_confidence_score IS NULL OR
    authenticity_confidence_score BETWEEN 0 AND 100
  );
ALTER TABLE report ADD COLUMN authenticity_flagged INTEGER
  CHECK (authenticity_flagged IS NULL OR authenticity_flagged IN (0, 1));
ALTER TABLE report ADD COLUMN authenticity_excluded_by_default INTEGER
  CHECK (
    authenticity_excluded_by_default IS NULL OR
    authenticity_excluded_by_default IN (0, 1)
  );
ALTER TABLE report ADD COLUMN authenticity_effective_disposition TEXT
  CHECK (
    authenticity_effective_disposition IS NULL OR
    authenticity_effective_disposition IN ('include', 'exclude')
  );

-- Legacy rows have no authenticity assessment. Newly assessed rows have the
-- complete frozen shape; a subset is a write-path defect and must abort.
CREATE TRIGGER report_authenticity_shape_insert
BEFORE INSERT ON report
WHEN NOT (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_provenance_source IS NOT NULL AND
    NEW.authenticity_provenance_observed_at IS NOT NULL AND
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
        NEW.authenticity_source_event_id IS NOT NULL
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;

CREATE TRIGGER report_authenticity_shape_update
BEFORE UPDATE OF
  authenticity_provenance_source,
  authenticity_provenance_observed_at,
  authenticity_source_event_id,
  authenticity_confidence_score,
  authenticity_flagged,
  authenticity_excluded_by_default,
  authenticity_effective_disposition
ON report
WHEN NOT (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_provenance_source IS NOT NULL AND
    NEW.authenticity_provenance_observed_at IS NOT NULL AND
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
        NEW.authenticity_source_event_id IS NOT NULL
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;

CREATE TABLE report_authenticity_reason (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  reason_index INTEGER NOT NULL,
  code TEXT NOT NULL,
  signal TEXT NOT NULL,
  detail TEXT NOT NULL,
  PRIMARY KEY (tenant_id, report_id, reason_index),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id),
  CHECK (reason_index >= 0),
  CHECK (signal IN ('supporting', 'concerning', 'unknown')),
  CHECK (length(code) > 0),
  CHECK (length(detail) > 0)
) WITHOUT ROWID;

CREATE TABLE report_authenticity_override (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  override_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, report_id, override_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id),
  CHECK (decision IN ('include', 'exclude', 'clear')),
  CHECK (length(trim(reason)) > 0),
  CHECK (length(trim(actor)) > 0)
) WITHOUT ROWID;

CREATE INDEX report_authenticity_override_by_tenant_report_at
  ON report_authenticity_override (
    tenant_id, report_id, at DESC, override_id DESC
  );

CREATE TRIGGER report_authenticity_override_no_update
BEFORE UPDATE ON report_authenticity_override
BEGIN
  SELECT RAISE(ABORT, 'report authenticity overrides are append-only');
END;

CREATE TRIGGER report_authenticity_override_no_delete
BEFORE DELETE ON report_authenticity_override
BEGIN
  SELECT RAISE(ABORT, 'report authenticity overrides are append-only');
END;

CREATE TABLE report_authenticity_replay (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  failure_detail TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, report_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id),
  CHECK (state IN ('pending', 'completed', 'failed')),
  CHECK (failure_detail IS NULL OR length(failure_detail) <= 500),
  CHECK (
    (state = 'failed' AND failure_detail IS NOT NULL) OR
    (state != 'failed' AND failure_detail IS NULL)
  )
) WITHOUT ROWID;

CREATE INDEX report_authenticity_replay_by_tenant_state
  ON report_authenticity_replay (tenant_id, state, updated_at);

CREATE TABLE alert_event_channel (
  tenant_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  channel_id TEXT NOT NULL,
  state TEXT NOT NULL,
  resolved_at TEXT,
  PRIMARY KEY (tenant_id, event_id, channel_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES alert_event (tenant_id, id),
  CHECK (
    state IN ('pending', 'delivered', 'permanently-failed', 'exhausted')
  ),
  CHECK (
    (state = 'pending' AND resolved_at IS NULL) OR
    (state != 'pending' AND resolved_at IS NOT NULL)
  )
) WITHOUT ROWID;

CREATE INDEX alert_event_channel_by_tenant_state_event
  ON alert_event_channel (tenant_id, state, event_id);

CREATE TABLE alert_digest_replacement_0012 (
  tenant_id TEXT NOT NULL,
  digest_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT,
  state TEXT NOT NULL,
  PRIMARY KEY (tenant_id, digest_id),
  UNIQUE (tenant_id, digest_id, channel_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  CHECK (state IN ('open', 'pending', 'delivered', 'failed')),
  CHECK (
    (state = 'open' AND period_end IS NULL) OR
    (state != 'open' AND period_end IS NOT NULL)
  )
);

INSERT INTO alert_digest_replacement_0012 (
  tenant_id, digest_id, channel_id, period_start, period_end, state
)
SELECT tenant_id, digest_id, channel_id, period_start, period_end, state
FROM alert_digest;

DROP TABLE alert_digest;
ALTER TABLE alert_digest_replacement_0012 RENAME TO alert_digest;

CREATE INDEX alert_digest_by_tenant_state_period_end
  ON alert_digest (tenant_id, state, period_end DESC);
CREATE INDEX alert_digest_by_tenant_channel_period
  ON alert_digest (tenant_id, channel_id, period_start, period_end);
CREATE UNIQUE INDEX alert_digest_one_open_by_tenant_channel
  ON alert_digest (tenant_id, channel_id)
  WHERE state = 'open';

CREATE TRIGGER alert_digest_member_open_insert
BEFORE INSERT ON alert_digest_member
WHEN NOT EXISTS (
  SELECT 1
  FROM alert_digest
  WHERE tenant_id = NEW.tenant_id
    AND digest_id = NEW.digest_id
    AND channel_id = NEW.channel_id
    AND state = 'open'
)
BEGIN
  SELECT RAISE(ABORT, 'digest membership is frozen after close');
END;

CREATE TRIGGER alert_digest_member_open_update
BEFORE UPDATE ON alert_digest_member
WHEN NOT EXISTS (
  SELECT 1
  FROM alert_digest
  WHERE tenant_id = OLD.tenant_id
    AND digest_id = OLD.digest_id
    AND channel_id = OLD.channel_id
    AND state = 'open'
)
OR NOT EXISTS (
  SELECT 1
  FROM alert_digest
  WHERE tenant_id = NEW.tenant_id
    AND digest_id = NEW.digest_id
    AND channel_id = NEW.channel_id
    AND state = 'open'
)
BEGIN
  SELECT RAISE(ABORT, 'digest membership is frozen after close');
END;

CREATE TRIGGER alert_digest_member_open_delete
BEFORE DELETE ON alert_digest_member
WHEN NOT EXISTS (
  SELECT 1
  FROM alert_digest
  WHERE tenant_id = OLD.tenant_id
    AND digest_id = OLD.digest_id
    AND channel_id = OLD.channel_id
    AND state = 'open'
)
BEGIN
  SELECT RAISE(ABORT, 'digest membership is frozen after close');
END;

CREATE TABLE alert_rule_evaluation_replacement_0012 (
  tenant_id TEXT NOT NULL,
  alert_rule_id INTEGER NOT NULL,
  scope_kind TEXT NOT NULL,
  domain TEXT,
  last_evaluated_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, alert_rule_id) REFERENCES alert_rule (tenant_id, id),
  CHECK (scope_kind IN ('domain', 'tenant')),
  CHECK (
    (scope_kind = 'domain' AND domain IS NOT NULL) OR
    (scope_kind = 'tenant' AND domain IS NULL)
  )
);

INSERT INTO alert_rule_evaluation_replacement_0012 (
  tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at
)
SELECT tenant_id, alert_rule_id, 'domain', domain, last_evaluated_at
FROM alert_rule_evaluation;

DROP TABLE alert_rule_evaluation;
ALTER TABLE alert_rule_evaluation_replacement_0012
  RENAME TO alert_rule_evaluation;

CREATE UNIQUE INDEX alert_rule_evaluation_domain_identity
  ON alert_rule_evaluation (tenant_id, alert_rule_id, domain)
  WHERE scope_kind = 'domain';
CREATE UNIQUE INDEX alert_rule_evaluation_tenant_identity
  ON alert_rule_evaluation (tenant_id, alert_rule_id)
  WHERE scope_kind = 'tenant';
CREATE INDEX alert_rule_evaluation_by_tenant_last_evaluated_at
  ON alert_rule_evaluation (tenant_id, last_evaluated_at);
