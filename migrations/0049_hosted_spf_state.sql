PRAGMA foreign_keys = ON;

CREATE TABLE hosted_spf_target (
  tenant_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  desired_revision_id TEXT,
  active_revision_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'failed', 'stale', 'rollback')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_verified_at TEXT,
  stale_at TEXT,
  failure_code TEXT,
  PRIMARY KEY (tenant_id, target_id),
  UNIQUE (tenant_id, policy_domain),
  FOREIGN KEY (tenant_id, policy_domain) REFERENCES monitored_domain (tenant_id, domain) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE hosted_spf_revision (
  tenant_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  source_cidrs_json TEXT NOT NULL CHECK (json_valid(source_cidrs_json)),
  txt_value TEXT NOT NULL,
  txt_sha256 TEXT NOT NULL,
  ttl INTEGER NOT NULL CHECK (ttl = 300),
  parent_spf_before TEXT NOT NULL,
  parent_spf_after TEXT NOT NULL,
  graph_proof_sha256 TEXT NOT NULL,
  graph_lookup_count_before INTEGER NOT NULL CHECK (graph_lookup_count_before BETWEEN 0 AND 9),
  graph_lookup_count_after INTEGER NOT NULL CHECK (graph_lookup_count_after BETWEEN 1 AND 10),
  graph_void_lookup_count INTEGER NOT NULL CHECK (graph_void_lookup_count BETWEEN 0 AND 2),
  previous_active_revision_id TEXT,
  requested_at TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  activated_at TEXT,
  authoritative_verified_at TEXT,
  recursive_verified_at TEXT,
  provider_version TEXT,
  failure_code TEXT,
  failure_detail TEXT,
  PRIMARY KEY (tenant_id, revision_id),
  FOREIGN KEY (tenant_id, target_id) REFERENCES hosted_spf_target (tenant_id, target_id) ON DELETE CASCADE,
  CHECK (json_type(source_cidrs_json) = 'array')
) WITHOUT ROWID;

CREATE TABLE hosted_spf_change (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  revision_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('request', 'validate', 'publish', 'authoritative-read-back', 'recursive-read-back', 'activate', 'mark-stale', 'freeze', 'rollback')),
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected', 'succeeded', 'failed')),
  actor TEXT,
  occurred_at TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  failure_code TEXT,
  detail TEXT,
  FOREIGN KEY (tenant_id, target_id) REFERENCES hosted_spf_target (tenant_id, target_id) ON DELETE CASCADE
);

CREATE TABLE hosted_spf_portability_bundle (
  tenant_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  portable_record TEXT NOT NULL,
  staged_at TEXT NOT NULL,
  cleanup_after TEXT NOT NULL,
  customer_confirmed_at TEXT,
  cleaned_at TEXT,
  PRIMARY KEY (tenant_id, target_id),
  FOREIGN KEY (tenant_id, target_id) REFERENCES hosted_spf_target (tenant_id, target_id) ON DELETE CASCADE,
  CHECK (cleanup_after > staged_at)
) WITHOUT ROWID;
