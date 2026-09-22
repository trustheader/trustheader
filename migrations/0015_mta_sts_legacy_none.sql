-- Materialize the public Worker's pre-versioning inactive policy for domains
-- that were already active when versioned policy serving was introduced.
-- Domains activated after this migration must use the publication service.
INSERT INTO mta_sts_policy_version
  (tenant_id, domain, policy_id, mode, mx_patterns, max_age, body,
   created_at, published_at)
SELECT d.tenant_id,
       d.domain,
       'Wave10LegacyNone',
       'none',
       '[]',
       86400,
       'version: STSv1' || char(13) || char(10) ||
       'mode: none' || char(13) || char(10) ||
       'max_age: 86400' || char(13) || char(10),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM monitored_domain AS d
WHERE d.is_active = 1
  AND NOT EXISTS (
    SELECT 1
    FROM mta_sts_policy AS p
    WHERE p.tenant_id = d.tenant_id
      AND p.domain = d.domain
  )
  AND NOT EXISTS (
    SELECT 1
    FROM mta_sts_policy_version AS v
    WHERE v.tenant_id = d.tenant_id
      AND v.domain = d.domain
      AND v.policy_id = 'Wave10LegacyNone'
  );

INSERT INTO mta_sts_policy
  (tenant_id, domain, policy_id, mode, mx_patterns, max_age, published_at)
SELECT d.tenant_id,
       d.domain,
       'Wave10LegacyNone',
       'none',
       '[]',
       86400,
       v.published_at
FROM monitored_domain AS d
JOIN mta_sts_policy_version AS v
  ON v.tenant_id = d.tenant_id
 AND v.domain = d.domain
 AND v.policy_id = 'Wave10LegacyNone'
 AND v.mode = 'none'
 AND v.mx_patterns = '[]'
 AND v.max_age = 86400
 AND v.body = 'version: STSv1' || char(13) || char(10) ||
              'mode: none' || char(13) || char(10) ||
              'max_age: 86400' || char(13) || char(10)
WHERE d.is_active = 1
  AND NOT EXISTS (
    SELECT 1
    FROM mta_sts_policy AS p
    WHERE p.tenant_id = d.tenant_id
      AND p.domain = d.domain
  );
