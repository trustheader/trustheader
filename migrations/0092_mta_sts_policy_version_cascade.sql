-- Removing a monitored domain failed with a foreign key violation whenever the domain had
-- MTA-STS policy history: the reference from mta_sts_policy_version to monitored_domain had no
-- ON DELETE action, unlike every other table that hangs off a monitored domain. Rebuild the table
-- with ON DELETE CASCADE so the version history is removed with its domain.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE mta_sts_policy_version_new (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  policy_id TEXT NOT NULL
    CHECK (length(policy_id) BETWEEN 1 AND 32)
    CHECK (policy_id NOT GLOB '*[^A-Za-z0-9]*'),
  mode TEXT NOT NULL CHECK (mode IN ('none', 'testing', 'enforce')),
  mx_patterns TEXT NOT NULL,
  max_age INTEGER NOT NULL CHECK (max_age >= 0 AND max_age <= 31557600),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published_at TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, domain) REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
);

INSERT INTO mta_sts_policy_version_new
  (id, tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at)
SELECT id, tenant_id, domain, policy_id, mode, mx_patterns, max_age, body, created_at, published_at
FROM mta_sts_policy_version;

DROP TABLE mta_sts_policy_version;
ALTER TABLE mta_sts_policy_version_new RENAME TO mta_sts_policy_version;

CREATE INDEX mta_sts_policy_version_by_domain_created
  ON mta_sts_policy_version (tenant_id, domain, created_at DESC);
CREATE INDEX mta_sts_policy_version_by_domain_policy_revision
  ON mta_sts_policy_version (tenant_id, domain, policy_id, id DESC);
CREATE INDEX mta_sts_policy_version_by_domain_published_revision
  ON mta_sts_policy_version (tenant_id, domain, published_at, id);
