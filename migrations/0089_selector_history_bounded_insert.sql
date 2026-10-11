-- Inserts can only add one authoritative snapshot to an already-correct cohort.
-- Merge that candidate into the at-most-twelve projection, then prune at most
-- thirteen rows. Never re-read the unbounded authoritative snapshot history here.
-- Keep 0081's exceptional update/delete refill triggers and expected/drift views:
-- those operations can re-admit snapshots outside the projection.
DROP TRIGGER dkim_selector_snapshot_history_insert;

CREATE TRIGGER dkim_selector_snapshot_history_insert
AFTER INSERT ON domain_dns_snapshot_record
WHEN NEW.record_kind = 'dkim'
  AND NEW.record_type = 'TXT'
  AND trim(NEW.selector_key) <> ''
BEGIN
  INSERT OR IGNORE INTO dkim_selector_snapshot_history
    (tenant_id, domain, selector_key, snapshot_id, observed_at)
  SELECT tenant_id, domain, lower(NEW.selector_key), id, observed_at
  FROM domain_dns_snapshot
  WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id;

  DELETE FROM dkim_selector_snapshot_history
  WHERE tenant_id = NEW.tenant_id
    AND domain = (
      SELECT domain FROM domain_dns_snapshot
      WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
    )
    AND selector_key = lower(NEW.selector_key)
    AND snapshot_id NOT IN (
      SELECT snapshot_id
      FROM dkim_selector_snapshot_history
      WHERE tenant_id = NEW.tenant_id
        AND domain = (
          SELECT domain FROM domain_dns_snapshot
          WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
        )
        AND selector_key = lower(NEW.selector_key)
      ORDER BY observed_at DESC, snapshot_id DESC
      LIMIT 12
    );
END;
