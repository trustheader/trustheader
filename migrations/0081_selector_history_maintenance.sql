-- Keep the bounded selector-history sidecar equal to the authoritative snapshot store.
DROP TRIGGER dkim_selector_snapshot_history_insert;

CREATE VIEW dkim_selector_snapshot_history_expected AS
SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
FROM (
  SELECT
    snapshot.tenant_id,
    snapshot.domain,
    lower(record.selector_key) AS selector_key,
    snapshot.id AS snapshot_id,
    snapshot.observed_at,
    ROW_NUMBER() OVER (
      PARTITION BY snapshot.tenant_id, snapshot.domain, lower(record.selector_key)
      ORDER BY snapshot.observed_at DESC, snapshot.id DESC
    ) AS history_rank
  FROM domain_dns_snapshot AS snapshot
  INNER JOIN domain_dns_snapshot_record AS record
    ON record.tenant_id = snapshot.tenant_id
   AND record.snapshot_id = snapshot.id
  WHERE record.record_kind = 'dkim'
    AND record.record_type = 'TXT'
    AND trim(record.selector_key) <> ''
  GROUP BY
    snapshot.tenant_id,
    snapshot.domain,
    lower(record.selector_key),
    snapshot.id,
    snapshot.observed_at
) AS ranked
WHERE history_rank <= 12;

CREATE VIEW dkim_selector_snapshot_history_drift AS
SELECT
  'missing' AS drift_kind,
  expected.tenant_id,
  expected."domain",
  expected.selector_key,
  expected.snapshot_id,
  expected.observed_at
FROM dkim_selector_snapshot_history_expected AS expected
LEFT JOIN dkim_selector_snapshot_history AS history
  ON history.tenant_id = expected.tenant_id
 AND history."domain" = expected."domain"
 AND history.selector_key = expected.selector_key
 AND history.snapshot_id = expected.snapshot_id
 AND history.observed_at = expected.observed_at
WHERE history.tenant_id IS NULL
UNION ALL
SELECT
  'unexpected' AS drift_kind,
  history.tenant_id,
  history."domain",
  history.selector_key,
  history.snapshot_id,
  history.observed_at
FROM dkim_selector_snapshot_history AS history
LEFT JOIN dkim_selector_snapshot_history_expected AS expected
  ON expected.tenant_id = history.tenant_id
 AND expected."domain" = history."domain"
 AND expected.selector_key = history.selector_key
 AND expected.snapshot_id = history.snapshot_id
 AND expected.observed_at = history.observed_at
WHERE expected.tenant_id IS NULL;

DELETE FROM dkim_selector_snapshot_history;
INSERT OR IGNORE INTO dkim_selector_snapshot_history
  (tenant_id, domain, selector_key, snapshot_id, observed_at)
SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
FROM dkim_selector_snapshot_history_expected;

CREATE TRIGGER dkim_selector_snapshot_history_insert
AFTER INSERT ON domain_dns_snapshot_record
WHEN NEW.record_kind = 'dkim'
  AND NEW.record_type = 'TXT'
  AND trim(NEW.selector_key) <> ''
BEGIN
  DELETE FROM dkim_selector_snapshot_history
  WHERE tenant_id = NEW.tenant_id
    AND domain = (
      SELECT domain FROM domain_dns_snapshot
      WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
    )
    AND selector_key = lower(NEW.selector_key);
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
      ROW_NUMBER() OVER (ORDER BY snapshot.observed_at DESC, snapshot.id DESC) AS history_rank
    FROM domain_dns_snapshot AS snapshot
    INNER JOIN domain_dns_snapshot_record AS record
      ON record.tenant_id = snapshot.tenant_id
     AND record.snapshot_id = snapshot.id
    WHERE snapshot.tenant_id = NEW.tenant_id
      AND snapshot.domain = (
        SELECT domain FROM domain_dns_snapshot
        WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
      )
      AND record.record_kind = 'dkim'
      AND record.record_type = 'TXT'
      AND lower(record.selector_key) = lower(NEW.selector_key)
      AND trim(record.selector_key) <> ''
    GROUP BY snapshot.tenant_id, snapshot.domain, lower(record.selector_key), snapshot.id, snapshot.observed_at
  ) AS ranked
  WHERE history_rank <= 12;
END;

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
    INNER JOIN domain_dns_snapshot_record AS record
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

CREATE TRIGGER dkim_selector_snapshot_history_record_delete
AFTER DELETE ON domain_dns_snapshot_record
WHEN OLD.record_kind = 'dkim'
  AND OLD.record_type = 'TXT'
  AND trim(OLD.selector_key) <> ''
BEGIN
  DELETE FROM dkim_selector_snapshot_history
  WHERE tenant_id = OLD.tenant_id
    AND domain = (
      SELECT domain FROM domain_dns_snapshot
      WHERE tenant_id = OLD.tenant_id AND id = OLD.snapshot_id
    )
    AND selector_key = lower(OLD.selector_key);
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
      ROW_NUMBER() OVER (ORDER BY snapshot.observed_at DESC, snapshot.id DESC) AS history_rank
    FROM domain_dns_snapshot AS snapshot
    INNER JOIN domain_dns_snapshot_record AS record
      ON record.tenant_id = snapshot.tenant_id
     AND record.snapshot_id = snapshot.id
    WHERE snapshot.tenant_id = OLD.tenant_id
      AND snapshot.domain = (
        SELECT domain FROM domain_dns_snapshot
        WHERE tenant_id = OLD.tenant_id AND id = OLD.snapshot_id
      )
      AND record.record_kind = 'dkim'
      AND record.record_type = 'TXT'
      AND lower(record.selector_key) = lower(OLD.selector_key)
      AND trim(record.selector_key) <> ''
    GROUP BY snapshot.tenant_id, snapshot.domain, lower(record.selector_key), snapshot.id, snapshot.observed_at
  ) AS ranked
  WHERE history_rank <= 12;
END;

CREATE TRIGGER dkim_selector_snapshot_history_snapshot_observed_at_update
AFTER UPDATE OF observed_at ON domain_dns_snapshot
WHEN NEW.observed_at IS NOT OLD.observed_at
BEGIN
  DELETE FROM dkim_selector_snapshot_history
  WHERE tenant_id = NEW.tenant_id
    AND domain = NEW.domain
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
    INNER JOIN domain_dns_snapshot_record AS record
      ON record.tenant_id = snapshot.tenant_id
     AND record.snapshot_id = snapshot.id
    WHERE snapshot.tenant_id = NEW.tenant_id
      AND snapshot.domain = NEW.domain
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

CREATE TRIGGER dkim_selector_snapshot_history_snapshot_delete
AFTER DELETE ON domain_dns_snapshot
BEGIN
  DELETE FROM dkim_selector_snapshot_history
  WHERE tenant_id = OLD.tenant_id AND domain = OLD."domain";
  INSERT OR IGNORE INTO dkim_selector_snapshot_history
    (tenant_id, domain, selector_key, snapshot_id, observed_at)
  SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
  FROM dkim_selector_snapshot_history_expected
  WHERE tenant_id = OLD.tenant_id AND domain = OLD."domain";
END;
