-- Cover the existing selector-history projection without changing its result set.
CREATE INDEX IF NOT EXISTS domain_dns_snapshot_record_selector_history_cover
ON domain_dns_snapshot_record (
  tenant_id, snapshot_id, selector_key, state, answer_index, value
)
WHERE record_kind = 'dkim'
  AND record_type = 'TXT'
  AND trim(selector_key) <> '';
