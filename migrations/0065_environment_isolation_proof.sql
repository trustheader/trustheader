PRAGMA foreign_keys = ON;

-- Temporary, tenant-scoped evidence for the live two-environment isolation proof.
-- One row per tenant bounds the proof state even when the authenticated caller
-- retries. Migration 0066 removes the table after the deployed teardown proof.
CREATE TABLE environment_isolation_proof (
  tenant_id TEXT PRIMARY KEY,
  marker TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (
    (length(marker) = 48 AND substr(marker, 41) = '-staging') OR
    (length(marker) = 51 AND substr(marker, 41) = '-production')
  ),
  CHECK (substr(marker, 1, 40) NOT GLOB '*[^0-9a-f]*'),
  CHECK (object_key = 'proof/environment-isolation/' || marker)
) WITHOUT ROWID;
