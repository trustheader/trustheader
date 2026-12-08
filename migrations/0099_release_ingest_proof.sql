-- Synthetic release evidence only. No tenant, raw report data or plaintext permit.
CREATE TABLE release_ingest_proof (
  proof_id TEXT PRIMARY KEY NOT NULL,
  deployment_run_id TEXT NOT NULL UNIQUE,
  release_sha TEXT NOT NULL CHECK (length(release_sha) = 40),
  body_sha256 TEXT NOT NULL CHECK (length(body_sha256) = 64),
  permit_sha256 TEXT NOT NULL CHECK (length(permit_sha256) = 64),
  expires_at INTEGER NOT NULL CHECK (expires_at > 0),
  processed_at INTEGER,
  parsed_report_id TEXT,
  parsed_policy_count INTEGER,
  parsed_success_count INTEGER,
  parsed_failure_count INTEGER,
  CHECK (processed_at IS NULL OR processed_at < expires_at)
) STRICT;

CREATE INDEX release_ingest_proof_expiry ON release_ingest_proof (expires_at, proof_id);
