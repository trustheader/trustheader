ALTER TABLE hosted_spf_revision ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0 CHECK (automatic IN (0,1));

-- Keep the full-row cascade index from 0095 covering after adding automatic.
DROP INDEX IF EXISTS hosted_spf_revision_by_target;
CREATE INDEX hosted_spf_revision_by_target
  ON hosted_spf_revision (tenant_id, target_id, source_cidrs_json, txt_value, txt_sha256,
    ttl, parent_spf_before, parent_spf_after, graph_proof_sha256, graph_lookup_count_before,
    graph_lookup_count_after, graph_void_lookup_count, previous_active_revision_id,
    requested_at, requested_by, activated_at, authoritative_verified_at, recursive_verified_at,
    provider_version, failure_code, failure_detail, automatic);

ALTER TABLE monitored_domain ADD COLUMN lookalike_liveness_cursor TEXT;

CREATE TABLE lookalike_finding (
 tenant_id TEXT NOT NULL,
 domain TEXT NOT NULL,
 candidate TEXT NOT NULL,
 issuance_id TEXT NOT NULL,
 observed_at TEXT NOT NULL,
 expires_at TEXT NOT NULL,
 techniques TEXT NOT NULL,
 source TEXT NOT NULL,
 mx INTEGER, a INTEGER, spf INTEGER, dmarc INTEGER,
 dismissed_at TEXT,
 id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))), UNIQUE(tenant_id,domain,id), PRIMARY KEY (tenant_id,domain,candidate,issuance_id),
 FOREIGN KEY (tenant_id,domain) REFERENCES monitored_domain (tenant_id,domain) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX lookalike_open ON lookalike_finding(tenant_id,domain,dismissed_at,observed_at DESC);

ALTER TABLE hosted_bimi_asset ADD COLUMN certificate_expires_at TEXT;

INSERT INTO alert_rule (tenant_id,rule_type,subject_domain,config_json,is_enabled,created_at,updated_at)
SELECT d.tenant_id,r.kind,d.domain,json_object(
 'configVersion',1,'delivery','digest','scope',json_array(d.domain),'channelIds',json_array(),
 'threshold',1,'evaluationIntervalSeconds',86400,'dedupeWindowSeconds',86400,
 'baselineWindowDays',NULL,'comparisonWindowDays',NULL,'suppressions',json_array(),
 'parameters',json_object('severity','warn')
),0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
FROM monitored_domain d CROSS JOIN (SELECT 'lookalike' AS kind UNION ALL SELECT 'bimi-expiry') r
WHERE d.is_active=1;
