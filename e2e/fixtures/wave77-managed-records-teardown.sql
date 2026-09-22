DELETE FROM domain_dns_snapshot_record
WHERE snapshot_id IN (
  'wave77-managed-proof-previous',
  'wave77-managed-proof-current'
);

DELETE FROM domain_dns_snapshot
WHERE id IN (
  'wave77-managed-proof-previous',
  'wave77-managed-proof-current'
);
