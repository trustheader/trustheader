-- Repair the assessed-authenticity shape after the 0016 report-table rebuild.
-- A complete assessment is valid when trusted provenance was exhausted and
-- therefore unavailable; provenance itself must still be wholly null or one
-- of the two complete frozen source shapes.
CREATE INDEX ingest_address_by_kind_key
  ON ingest_address (address_kind, address_key);

CREATE INDEX report_by_tenant_domain_type_period_end_authenticity
  ON report (
    tenant_id,
    policy_domain,
    report_type,
    period_end,
    authenticity_effective_disposition
  );

-- Override UUIDs are identifiers, not ordering authority. Rebuild the
-- append-only table with a tenant/report-local commit order so decisions that
-- share a millisecond still have one deterministic winner.
DROP TRIGGER report_authenticity_override_no_update;
DROP TRIGGER report_authenticity_override_no_delete;
DROP TRIGGER dmarc_failure_report_delete_authenticity_overrides;
DROP INDEX report_authenticity_override_by_tenant_report_at;

ALTER TABLE report_authenticity_override
  RENAME TO migration_0018_report_authenticity_override;

CREATE TABLE report_authenticity_override (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  override_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL,
  commit_order INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, report_id, override_id),
  UNIQUE (tenant_id, report_id, commit_order),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id),
  CHECK (decision IN ('include', 'exclude', 'clear')),
  CHECK (length(trim(reason)) > 0),
  CHECK (length(trim(actor)) > 0),
  CHECK (commit_order > 0)
) WITHOUT ROWID;

INSERT INTO report_authenticity_override (
  tenant_id, report_id, override_id, decision, reason, actor, at, commit_order
)
SELECT
  tenant_id, report_id, override_id, decision, reason, actor, at,
  ROW_NUMBER() OVER (
    PARTITION BY tenant_id, report_id
    ORDER BY at, override_id
  )
FROM migration_0018_report_authenticity_override;

DROP TABLE migration_0018_report_authenticity_override;

CREATE INDEX report_authenticity_override_by_tenant_report_order
  ON report_authenticity_override (
    tenant_id, report_id, commit_order DESC
  );

CREATE TRIGGER report_authenticity_override_no_update
BEFORE UPDATE ON report_authenticity_override
BEGIN
  SELECT RAISE(ABORT, 'report authenticity overrides are append-only');
END;

CREATE TRIGGER report_authenticity_override_no_delete
BEFORE DELETE ON report_authenticity_override
WHEN NOT EXISTS (
  SELECT 1
  FROM failure_report_purge_authorization
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.report_id
)
BEGIN
  SELECT RAISE(ABORT, 'report authenticity overrides are append-only');
END;

-- A claim is distinct from a retryable failure. The token prevents a stale
-- worker from completing or failing a newer claim.
DROP INDEX report_authenticity_replay_by_tenant_state;

ALTER TABLE report_authenticity_replay
  RENAME TO migration_0018_report_authenticity_replay;

CREATE TABLE report_authenticity_replay (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  state TEXT NOT NULL,
  failure_detail TEXT,
  claim_token TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, report_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id),
  CHECK (state IN ('pending', 'in-flight', 'completed', 'failed')),
  CHECK (failure_detail IS NULL OR length(failure_detail) <= 500),
  CHECK (
    (state = 'in-flight' AND claim_token IS NOT NULL AND failure_detail IS NULL)
    OR
    (state = 'failed' AND claim_token IS NULL AND failure_detail IS NOT NULL)
    OR
    (state IN ('pending', 'completed') AND claim_token IS NULL
      AND failure_detail IS NULL)
  )
) WITHOUT ROWID;

INSERT INTO report_authenticity_replay (
  tenant_id, report_id, state, failure_detail, claim_token, updated_at
)
SELECT tenant_id, report_id, state, failure_detail, NULL, updated_at
FROM migration_0018_report_authenticity_replay;

DROP TABLE migration_0018_report_authenticity_replay;

CREATE INDEX report_authenticity_replay_by_tenant_state
  ON report_authenticity_replay (tenant_id, state, updated_at);

CREATE TRIGGER dmarc_failure_report_delete_authenticity_overrides
BEFORE DELETE ON report
WHEN OLD.report_type = 'dmarc-failure'
BEGIN
  DELETE FROM dmarc_failure_report
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.id;

  INSERT INTO failure_report_purge_authorization (tenant_id, report_id)
  VALUES (OLD.tenant_id, OLD.id);

  DELETE FROM report_authenticity_override
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.id;

  DELETE FROM failure_report_purge_authorization
  WHERE tenant_id = OLD.tenant_id
    AND report_id = OLD.id;
END;

DROP TRIGGER report_authenticity_shape_insert;
DROP TRIGGER report_authenticity_shape_update;

CREATE TRIGGER report_authenticity_shape_insert
BEFORE INSERT ON report
WHEN CASE WHEN (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source IS NULL AND
        NEW.authenticity_provenance_observed_at IS NULL AND
        NEW.authenticity_source_event_id IS NULL
      ) OR (
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NOT NULL
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
) THEN 0 ELSE 1 END = 1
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
WHEN CASE WHEN (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source IS NULL AND
        NEW.authenticity_provenance_observed_at IS NULL AND
        NEW.authenticity_source_event_id IS NULL
      ) OR (
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NOT NULL
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
) THEN 0 ELSE 1 END = 1
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;
