PRAGMA foreign_keys = ON;

ALTER TABLE pre_resolution_processing_lease RENAME TO pre_resolution_processing_lease_previous;

CREATE TABLE pre_resolution_processing_lease (
  r2_key TEXT PRIMARY KEY,
  claim_token TEXT NOT NULL,
  claim_kind TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (r2_key) REFERENCES pre_resolution_ingest_archive (r2_key) ON DELETE CASCADE,
  CHECK (length(claim_token) BETWEEN 1 AND 128),
  CHECK (claim_kind IN ('processing', 'retention', 'replay')),
  CHECK (claimed_at >= 0),
  CHECK (expires_at > claimed_at)
) WITHOUT ROWID;

INSERT INTO pre_resolution_processing_lease
  SELECT r2_key, claim_token, claim_kind, claimed_at, expires_at
  FROM pre_resolution_processing_lease_previous;
DROP TABLE pre_resolution_processing_lease_previous;
CREATE INDEX pre_resolution_processing_lease_by_expiry
  ON pre_resolution_processing_lease (expires_at, r2_key);
