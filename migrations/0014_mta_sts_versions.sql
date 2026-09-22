CREATE TABLE IF NOT EXISTS mta_sts_policy_version (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  policy_id TEXT NOT NULL
    CHECK (length(policy_id) BETWEEN 1 AND 32)
    CHECK (policy_id NOT GLOB '*[^A-Za-z0-9]*'),
  mode TEXT NOT NULL CHECK (mode IN ('none', 'testing', 'enforce')),
  mx_patterns TEXT NOT NULL,
  max_age INTEGER NOT NULL CHECK (max_age BETWEEN 0 AND 31557600),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  published_at TEXT,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, domain, policy_id),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
);

CREATE INDEX IF NOT EXISTS mta_sts_policy_version_by_domain_created
  ON mta_sts_policy_version (tenant_id, domain, created_at DESC);
