-- Two remaining paths scanned the whole tenant after migration 0093:
-- 1. dkim_key_observation was a WITHOUT ROWID table keyed by (tenant_id, snapshot_id, selector).
--    Without sqlite_stat1 statistics, SQLite preferred scanning its primary key by (tenant_id=?)
--    over the secondary index on (tenant_id, domain, ...) during monitored_domain ON DELETE CASCADE.
--    Rebuilding it as a standard rowid table keeps the same primary key and constraints while letting
--    the monitored_domain cascade use dkim_key_observation_by_tenant_domain_lookup_observed.
-- 2. The two update triggers from migration 0081 used INNER JOIN between domain_dns_snapshot and
--    domain_dns_snapshot_record, letting SQLite scan every DKIM TXT record in the tenant instead
--    of driving from domain_dns_snapshot_by_tenant_domain_observed_at for the target domain.

PRAGMA defer_foreign_keys = ON;

CREATE TABLE dkim_key_observation_new (
  tenant_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  selector TEXT NOT NULL,
  lookup_name TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('present', 'absent', 'unresolved', 'ambiguous')),
  answer_count INTEGER NOT NULL CHECK (answer_count >= 0),
  key_fingerprint TEXT,
  cname_target TEXT,
  PRIMARY KEY (tenant_id, snapshot_id, selector),
  FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES domain_dns_snapshot (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE,
  CHECK (length(selector) > 0),
  CHECK (length(lookup_name) > 0),
  CHECK (
    (state = 'present' AND answer_count = 1 AND key_fingerprint IS NOT NULL AND cname_target IS NULL) OR
    (state = 'present' AND answer_count = 0 AND key_fingerprint IS NULL AND cname_target IS NOT NULL) OR
    (state = 'absent' AND answer_count = 0 AND key_fingerprint IS NULL AND cname_target IS NULL) OR
    (state = 'unresolved' AND answer_count = 0 AND key_fingerprint IS NULL AND cname_target IS NULL) OR
    (state = 'ambiguous' AND answer_count > 1 AND key_fingerprint IS NULL AND cname_target IS NULL)
  )
);

INSERT INTO dkim_key_observation_new
  (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state,
   answer_count, key_fingerprint, cname_target)
SELECT
  tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state,
  answer_count, key_fingerprint, cname_target
FROM dkim_key_observation;

DROP TABLE dkim_key_observation;
ALTER TABLE dkim_key_observation_new RENAME TO dkim_key_observation;

CREATE INDEX dkim_key_observation_by_tenant_domain_lookup_observed
  ON dkim_key_observation (tenant_id, domain, lookup_name, observed_at, selector);

CREATE TRIGGER dkim_key_observation_immutable_update
BEFORE UPDATE ON dkim_key_observation
BEGIN
  SELECT RAISE(ABORT, 'dkim key observations are immutable');
END;

DROP TRIGGER dkim_selector_snapshot_history_record_update;

-- Drive from domain_dns_snapshot (tenant_id, domain) with CROSS JOIN so updating a record never
-- scans another domain's DKIM TXT records in the same tenant.
CREATE TRIGGER dkim_selector_snapshot_history_record_update
AFTER UPDATE OF selector_key, record_kind, record_type ON domain_dns_snapshot_record
WHEN (OLD.record_kind = 'dkim' AND OLD.record_type = 'TXT' AND trim(OLD.selector_key) <> '')
  OR (NEW.record_kind = 'dkim' AND NEW.record_type = 'TXT' AND trim(NEW.selector_key) <> '')
BEGIN
  DELETE FROM dkim_selector_snapshot_history
  WHERE tenant_id = NEW.tenant_id
    AND domain = (
      SELECT domain FROM domain_dns_snapshot
      WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
    )
    AND selector_key IN (lower(OLD.selector_key), lower(NEW.selector_key));
  INSERT OR IGNORE INTO dkim_selector_snapshot_history
    (tenant_id, domain, selector_key, snapshot_id, observed_at)
  SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
  FROM (
    SELECT
      snapshot.tenant_id,
      snapshot.domain,
      lower(record.selector_key) AS selector_key,
      snapshot.id AS snapshot_id,
      snapshot.observed_at,
      ROW_NUMBER() OVER (
        PARTITION BY lower(record.selector_key)
        ORDER BY snapshot.observed_at DESC, snapshot.id DESC
      ) AS history_rank
    FROM domain_dns_snapshot AS snapshot
    CROSS JOIN domain_dns_snapshot_record AS record
      ON record.tenant_id = snapshot.tenant_id
     AND record.snapshot_id = snapshot.id
    WHERE snapshot.tenant_id = NEW.tenant_id
      AND snapshot.domain = (
        SELECT domain FROM domain_dns_snapshot
        WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
      )
      AND record.record_kind = 'dkim'
      AND record.record_type = 'TXT'
      AND lower(record.selector_key) IN (lower(OLD.selector_key), lower(NEW.selector_key))
      AND trim(record.selector_key) <> ''
    GROUP BY snapshot.tenant_id, snapshot.domain, lower(record.selector_key), snapshot.id, snapshot.observed_at
  ) AS ranked
  WHERE history_rank <= 12;
END;

DROP TRIGGER dkim_selector_snapshot_history_snapshot_observed_at_update;

-- Guard on affected DKIM TXT records and drive from domain_dns_snapshot (tenant_id, domain) with
-- CROSS JOIN so changing observed_at never scans other domains in the same tenant.
CREATE TRIGGER dkim_selector_snapshot_history_snapshot_observed_at_update
AFTER UPDATE OF observed_at ON domain_dns_snapshot
WHEN NEW.observed_at IS NOT OLD.observed_at
  AND EXISTS (
    SELECT 1
    FROM domain_dns_snapshot_record AS affected
    WHERE affected.tenant_id = NEW.tenant_id
      AND affected.snapshot_id = NEW.id
      AND affected.record_kind = 'dkim'
      AND affected.record_type = 'TXT'
      AND trim(affected.selector_key) <> ''
  )
BEGIN
  DELETE FROM dkim_selector_snapshot_history
  WHERE tenant_id = NEW.tenant_id
    AND domain = NEW."domain"
    AND selector_key IN (
      SELECT lower(record.selector_key)
      FROM domain_dns_snapshot_record AS record
      WHERE record.tenant_id = NEW.tenant_id
        AND record.snapshot_id = NEW.id
        AND record.record_kind = 'dkim'
        AND record.record_type = 'TXT'
        AND trim(record.selector_key) <> ''
    );
  INSERT OR IGNORE INTO dkim_selector_snapshot_history
    (tenant_id, domain, selector_key, snapshot_id, observed_at)
  SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
  FROM (
    SELECT
      snapshot.tenant_id,
      snapshot.domain,
      lower(record.selector_key) AS selector_key,
      snapshot.id AS snapshot_id,
      snapshot.observed_at,
      ROW_NUMBER() OVER (
        PARTITION BY lower(record.selector_key)
        ORDER BY snapshot.observed_at DESC, snapshot.id DESC
      ) AS history_rank
    FROM domain_dns_snapshot AS snapshot
    CROSS JOIN domain_dns_snapshot_record AS record
      ON record.tenant_id = snapshot.tenant_id
     AND record.snapshot_id = snapshot.id
    WHERE snapshot.tenant_id = NEW.tenant_id
      AND snapshot.domain = NEW."domain"
      AND record.record_kind = 'dkim'
      AND record.record_type = 'TXT'
      AND lower(record.selector_key) IN (
        SELECT lower(affected.selector_key)
        FROM domain_dns_snapshot_record AS affected
        WHERE affected.tenant_id = NEW.tenant_id
          AND affected.snapshot_id = NEW.id
          AND affected.record_kind = 'dkim'
          AND affected.record_type = 'TXT'
          AND trim(affected.selector_key) <> ''
      )
      AND trim(record.selector_key) <> ''
    GROUP BY snapshot.tenant_id, snapshot.domain, lower(record.selector_key), snapshot.id, snapshot.observed_at
  ) AS ranked
  WHERE history_rank <= 12;
END;
