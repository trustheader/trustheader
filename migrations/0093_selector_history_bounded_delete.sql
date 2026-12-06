-- Removing a long-monitored domain timed out (issue #656). Deleting one snapshot re-ranked selector
-- history for the whole tenant several times over: the snapshot delete trigger rebuilt the
-- domain's projection from the unbounded expected view, every cascaded DKIM TXT record fired
-- the record delete trigger, whose re-rank query scanned every DKIM record in the tenant, and the
-- projection had no index for its foreign key to the snapshot.
--
-- The projection holds the newest twelve snapshots per selector, so a delete can only change it
-- when the deleted snapshot or record is in the projection. A snapshot delete needs a refill only
-- when an older snapshot of the domain exists to take its place, so deleting the oldest snapshot,
-- as retention and domain removal do, never re-reads the history. Inserts keep 0089's bounded
-- trigger, updates keep 0081's triggers, and the expected and drift views are unchanged.

-- Serves the foreign key cascade from domain_dns_snapshot and the triggers below. It carries
-- observed_at so it covers every column: without statistics the planner otherwise prefers a
-- tenant-wide scan of the primary key over a two-column secondary index on this table.
CREATE INDEX dkim_selector_snapshot_history_by_snapshot
  ON dkim_selector_snapshot_history (tenant_id, snapshot_id, observed_at);

DROP TRIGGER dkim_selector_snapshot_history_snapshot_delete;

-- Runs before the row goes, while the deleted snapshot's projection rows still name its
-- selectors; the foreign key cascade then removes those rows. The refill excludes the deleted
-- snapshot and reads only this domain's snapshots, driven by the snapshot index.
CREATE TRIGGER dkim_selector_snapshot_history_snapshot_delete
BEFORE DELETE ON domain_dns_snapshot
WHEN EXISTS (
    SELECT 1 FROM dkim_selector_snapshot_history
    WHERE tenant_id = OLD.tenant_id AND snapshot_id = OLD.id
  )
  AND EXISTS (
    SELECT 1 FROM domain_dns_snapshot AS older
    WHERE older.tenant_id = OLD.tenant_id
      AND older.domain = OLD.domain
      AND (
        older.observed_at < OLD.observed_at
        OR (older.observed_at = OLD.observed_at AND older.id < OLD.id)
      )
  )
BEGIN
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
    WHERE snapshot.tenant_id = OLD.tenant_id
      AND snapshot.domain = OLD.domain
      AND snapshot.id <> OLD.id
      AND record.record_kind = 'dkim'
      AND record.record_type = 'TXT'
      AND trim(record.selector_key) <> ''
      AND lower(record.selector_key) IN (
        SELECT selector_key FROM dkim_selector_snapshot_history
        WHERE tenant_id = OLD.tenant_id AND snapshot_id = OLD.id
      )
    GROUP BY snapshot.tenant_id, snapshot.domain, lower(record.selector_key), snapshot.id, snapshot.observed_at
  ) AS ranked
  WHERE history_rank <= 12;
END;

DROP TRIGGER dkim_selector_snapshot_history_record_delete;

-- Does nothing unless the record's snapshot still exists and is in the selector's projection.
-- A record removed by its snapshot's cascade finds the snapshot already gone (the old body was a
-- no-op there too), and a record outside the newest twelve cannot change the projection.
CREATE TRIGGER dkim_selector_snapshot_history_record_delete
AFTER DELETE ON domain_dns_snapshot_record
WHEN OLD.record_kind = 'dkim'
  AND OLD.record_type = 'TXT'
  AND trim(OLD.selector_key) <> ''
  AND EXISTS (
    SELECT 1
    FROM domain_dns_snapshot AS snapshot
    INNER JOIN dkim_selector_snapshot_history AS history
      ON history.tenant_id = snapshot.tenant_id
     AND history.domain = snapshot.domain
     AND history.selector_key = lower(OLD.selector_key)
     AND history.snapshot_id = snapshot.id
    WHERE snapshot.tenant_id = OLD.tenant_id AND snapshot.id = OLD.snapshot_id
  )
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
    CROSS JOIN domain_dns_snapshot_record AS record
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
