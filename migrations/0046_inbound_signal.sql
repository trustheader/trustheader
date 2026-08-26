PRAGMA foreign_keys = ON;

CREATE TABLE inbound_signal (
  tenant_id TEXT NOT NULL,
  signal_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'self-spoof', 'lookalike', 'reply-to-mismatch', 'first-contact-surge', 'not-assessable'
  )),
  subject_correspondent_domain TEXT NOT NULL,
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  observed_at TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  PRIMARY KEY (tenant_id, signal_id),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, subject_correspondent_domain)
    REFERENCES correspondent (tenant_id, sender_domain)
    ON DELETE CASCADE,
  CHECK (length(evidence_json) <= 16384),
  CHECK (length(dedupe_key) BETWEEN 1 AND 512)
) WITHOUT ROWID;

CREATE INDEX inbound_signal_by_tenant_subject_observed
  ON inbound_signal (tenant_id, subject_correspondent_domain, observed_at DESC, signal_id);

CREATE TABLE inbound_assessability (
  tenant_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('assessable', 'not-assessable', 'unavailable')),
  assessed_at TEXT NOT NULL,
  reason TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (reason IS NULL OR length(reason) <= 1024)
) WITHOUT ROWID;
