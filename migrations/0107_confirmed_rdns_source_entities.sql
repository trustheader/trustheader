-- Reverse-DNS base-domain attribution requires forward confirmation (fcrdns_ok = 1).
-- Re-evaluate stored ptr-base-domain address mappings whose source row is not
-- forward-confirmed to their weak ASN or per-address entity without deleting
-- any source_entity or operator decision rows.

INSERT INTO source_entity (
  tenant_id, entity_key, name, attribution, weak, proposed_decision, decision_conflict
)
SELECT
  source.tenant_id,
  CASE
    WHEN source.asn IS NOT NULL THEN 'asn:' || source.asn
    ELSE 'address:' || source.ip
  END AS target_entity_key,
  CASE
    WHEN source.asn IS NOT NULL THEN COALESCE(
      MAX(NULLIF(TRIM(source.as_org), '')),
      'AS' || MAX(source.asn)
    )
    ELSE MAX(source.ip)
  END AS target_name,
  CASE
    WHEN source.asn IS NOT NULL THEN 'asn-weak'
    ELSE 'unresolved'
  END AS target_attribution,
  CASE
    WHEN source.asn IS NOT NULL THEN 1
    ELSE 0
  END AS target_weak,
  NULL,
  NULL
FROM source_entity_address AS address
INNER JOIN source_entity AS entity
  ON entity.tenant_id = address.tenant_id
 AND entity.entity_key = address.entity_key
INNER JOIN source
  ON source.tenant_id = address.tenant_id
 AND source.ip = address.source_ip
WHERE (entity.attribution = 'ptr-base-domain' OR substr(entity.entity_key, 1, 7) = 'domain:')
  AND COALESCE(source.fcrdns_ok, 0) <> 1
GROUP BY
  source.tenant_id,
  CASE
    WHEN source.asn IS NOT NULL THEN 'asn:' || source.asn
    ELSE 'address:' || source.ip
  END,
  CASE
    WHEN source.asn IS NOT NULL THEN 'asn-weak'
    ELSE 'unresolved'
  END,
  CASE
    WHEN source.asn IS NOT NULL THEN 1
    ELSE 0
  END
ON CONFLICT (tenant_id, entity_key) DO NOTHING;

UPDATE source_entity_address
SET entity_key = (
  SELECT CASE
    WHEN source.asn IS NOT NULL THEN 'asn:' || source.asn
    ELSE 'address:' || source.ip
  END
  FROM source
  WHERE source.tenant_id = source_entity_address.tenant_id
    AND source.ip = source_entity_address.source_ip
)
WHERE EXISTS (
  SELECT 1
  FROM source_entity AS entity
  INNER JOIN source
    ON source.tenant_id = source_entity_address.tenant_id
   AND source.ip = source_entity_address.source_ip
  WHERE entity.tenant_id = source_entity_address.tenant_id
    AND entity.entity_key = source_entity_address.entity_key
    AND (entity.attribution = 'ptr-base-domain' OR substr(entity.entity_key, 1, 7) = 'domain:')
    AND COALESCE(source.fcrdns_ok, 0) <> 1
);
