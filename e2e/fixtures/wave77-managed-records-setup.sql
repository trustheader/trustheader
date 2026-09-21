-- Temporary deployed-browser proof data. The workflow removes these exact
-- snapshot IDs in an always() cleanup step. The next setup also removes stale
-- copies first so an interrupted runner cannot create duplicate state.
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

INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
SELECT
  tenant_id,
  'wave77-managed-proof-previous',
  domain,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+30 minutes'),
  'on-demand'
FROM monitored_domain
WHERE is_active = 1
  AND domain = (
    SELECT MIN(candidate.domain)
    FROM monitored_domain AS candidate
    WHERE candidate.tenant_id = monitored_domain.tenant_id
      AND candidate.is_active = 1
  );

INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
SELECT
  tenant_id,
  'wave77-managed-proof-current',
  domain,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+30 minutes', '+1 second'),
  'on-demand'
FROM monitored_domain
WHERE is_active = 1
  AND domain = (
    SELECT MIN(candidate.domain)
    FROM monitored_domain AS candidate
    WHERE candidate.tenant_id = monitored_domain.tenant_id
      AND candidate.is_active = 1
  );

INSERT INTO domain_dns_snapshot_record (
  tenant_id,
  snapshot_id,
  record_kind,
  lookup_name,
  record_type,
  selector_key,
  answer_index,
  state,
  value,
  preference,
  error_code
)
SELECT tenant_id, id, 'wave77-proof-unmanaged', 'wave77-unmanaged.invalid', 'TXT', '', 0,
       'present', 'wave77-previous-value', NULL, NULL
FROM domain_dns_snapshot
WHERE id = 'wave77-managed-proof-previous'
UNION ALL
SELECT tenant_id, id, 'external-authorization',
       '_wave77-eligible.reports.example.invalid', 'TXT', '', 0,
       'present', 'v=DMARC1;', NULL, NULL
FROM domain_dns_snapshot
WHERE id = 'wave77-managed-proof-previous'
UNION ALL
SELECT tenant_id, id, 'external-authorization',
       '_wave77-ineligible.reports.example.invalid', 'TXT', '', 0,
       'absent', NULL, NULL, NULL
FROM domain_dns_snapshot
WHERE id = 'wave77-managed-proof-previous';

INSERT INTO domain_dns_snapshot_record (
  tenant_id,
  snapshot_id,
  record_kind,
  lookup_name,
  record_type,
  selector_key,
  answer_index,
  state,
  value,
  preference,
  error_code
)
SELECT tenant_id, id, 'wave77-proof-unmanaged', 'wave77-unmanaged.invalid', 'TXT', '', 0,
       'absent', NULL, NULL, NULL
FROM domain_dns_snapshot
WHERE id = 'wave77-managed-proof-current'
UNION ALL
SELECT tenant_id, id, 'external-authorization',
       '_wave77-eligible.reports.example.invalid', 'TXT', '', 0,
       'absent', NULL, NULL, NULL
FROM domain_dns_snapshot
WHERE id = 'wave77-managed-proof-current'
UNION ALL
SELECT tenant_id, id, 'external-authorization',
       '_wave77-ineligible.reports.example.invalid', 'TXT', '', 0,
       'present', 'v=DMARC1;', NULL, NULL
FROM domain_dns_snapshot
WHERE id = 'wave77-managed-proof-current';
