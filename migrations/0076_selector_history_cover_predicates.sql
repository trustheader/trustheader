-- Include predicate columns so SQLite can recognize the covering projection.
DROP INDEX IF EXISTS domain_dns_snapshot_record_selector_history_cover;
CREATE INDEX domain_dns_snapshot_record_selector_history_cover
ON domain_dns_snapshot_record (
  tenant_id, snapshot_id, record_kind, record_type,
  selector_key, state, answer_index, value
)
WHERE record_kind = 'dkim'
  AND record_type = 'TXT'
  AND trim(selector_key) <> '';
