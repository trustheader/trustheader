PRAGMA foreign_keys = ON;

-- This is a reduced, immutable projection of the DNS snapshot ledger. The
-- snapshot remains authoritative for raw DNS answers; this table stores only
-- the stable key identity and delegation outcome needed by key-age history.
CREATE TABLE dkim_key_observation (
  tenant_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  selector TEXT NOT NULL,
  lookup_name TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('present', 'absent', 'unresolved', 'ambiguous')),
  answer_count INTEGER NOT NULL CHECK (answer_count >= 0),
  key_fingerprint TEXT,
  cname_target TEXT,
  PRIMARY KEY (tenant_id, snapshot_id, selector),
  FOREIGN KEY (tenant_id, snapshot_id)
    REFERENCES domain_dns_snapshot (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE,
  CHECK (length(selector) > 0),
  CHECK (length(lookup_name) > 0),
  CHECK (
    (state = 'present' AND answer_count = 1 AND key_fingerprint IS NOT NULL AND cname_target IS NULL) OR
    (state = 'present' AND answer_count = 0 AND key_fingerprint IS NULL AND cname_target IS NOT NULL) OR
    (state = 'absent' AND answer_count = 0 AND key_fingerprint IS NULL AND cname_target IS NULL) OR
    (state = 'unresolved' AND answer_count = 0 AND key_fingerprint IS NULL AND cname_target IS NULL) OR
    (state = 'ambiguous' AND answer_count > 1 AND key_fingerprint IS NULL AND cname_target IS NULL)
  )
) WITHOUT ROWID;

CREATE INDEX dkim_key_observation_by_tenant_domain_lookup_observed
  ON dkim_key_observation (tenant_id, domain, lookup_name, observed_at, selector);

CREATE TRIGGER dkim_key_observation_immutable_update
BEFORE UPDATE ON dkim_key_observation
BEGIN
  SELECT RAISE(ABORT, 'dkim key observations are immutable');
END;
