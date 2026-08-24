PRAGMA foreign_keys = ON;

-- Historical triage rows remain unkeyed. A domain is recorded only when a
-- successful parser establishes it for a new or subsequently retried row.
ALTER TABLE ingest_triage
ADD COLUMN policy_domain TEXT;

CREATE INDEX ingest_triage_by_tenant_domain_status_seen
  ON ingest_triage (tenant_id, policy_domain, reprocess_status, last_seen_at DESC, id DESC);
