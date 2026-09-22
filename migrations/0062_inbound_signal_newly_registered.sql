PRAGMA defer_foreign_keys = ON;

CREATE TABLE inbound_signal_rebuilt (
  tenant_id TEXT NOT NULL,
  signal_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'self-spoof', 'lookalike', 'reply-to-mismatch', 'first-contact-surge', 'newly-registered', 'not-assessable'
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

INSERT INTO inbound_signal_rebuilt (
  tenant_id, signal_id, kind, subject_correspondent_domain, evidence_json, observed_at, dedupe_key
)
SELECT tenant_id, signal_id, kind, subject_correspondent_domain, evidence_json, observed_at, dedupe_key
FROM inbound_signal;

DROP TABLE inbound_signal;
ALTER TABLE inbound_signal_rebuilt RENAME TO inbound_signal;

CREATE INDEX inbound_signal_by_tenant_subject_observed
  ON inbound_signal (tenant_id, subject_correspondent_domain, observed_at DESC, signal_id);
