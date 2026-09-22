-- Derived bounded read projection. domain_dns_snapshot_record remains authoritative.
CREATE TABLE dkim_selector_snapshot_history (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  selector_key TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, domain, selector_key, snapshot_id),
  FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES domain_dns_snapshot (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE,
  CHECK (length(trim(selector_key)) > 0)
) WITHOUT ROWID;

INSERT OR IGNORE INTO dkim_selector_snapshot_history
  (tenant_id, domain, selector_key, snapshot_id, observed_at)
SELECT
  snapshot.tenant_id,
  snapshot.domain,
  lower(record.selector_key),
  snapshot.id,
  snapshot.observed_at
FROM domain_dns_snapshot AS snapshot
INNER JOIN domain_dns_snapshot_record AS record
  ON record.tenant_id = snapshot.tenant_id
 AND record.snapshot_id = snapshot.id
WHERE record.record_kind = 'dkim'
  AND record.record_type = 'TXT'
  AND trim(record.selector_key) <> '';

DELETE FROM dkim_selector_snapshot_history AS history
WHERE EXISTS (
  SELECT 1
  FROM dkim_selector_snapshot_history AS newer
  WHERE newer.tenant_id = history.tenant_id
    AND newer."domain" = history."domain"
    AND newer.selector_key = history.selector_key
    AND (
      newer.observed_at > history.observed_at
      OR (newer.observed_at = history.observed_at AND newer.snapshot_id > history.snapshot_id)
    )
  LIMIT 12 OFFSET 11
);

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
