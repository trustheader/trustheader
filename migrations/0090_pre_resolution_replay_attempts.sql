-- Bound scheduled replay independently of transient processing/retention leases.
-- Existing unresolved lifecycles start with the full budget; preserve all evidence.
ALTER TABLE pre_resolution_ingest_archive
  ADD COLUMN replay_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(replay_attempts) = 'integer' AND replay_attempts BETWEEN 0 AND 8);
