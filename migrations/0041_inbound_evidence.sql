PRAGMA foreign_keys = ON;

CREATE TABLE correspondent (
  tenant_id TEXT NOT NULL,
  sender_domain TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  observed_count INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, sender_domain),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (observed_count > 0)
);

CREATE TABLE inbound_evidence (
  tenant_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  correspondent_sender_domain TEXT NOT NULL,
  received_at TEXT NOT NULL,
  classification TEXT NOT NULL,
  dimensions_json TEXT NOT NULL,
  verdicts_json TEXT NOT NULL,
  verdict_provenance TEXT NOT NULL,
  PRIMARY KEY (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, correspondent_sender_domain)
    REFERENCES correspondent (tenant_id, sender_domain)
    ON DELETE CASCADE,
  CHECK (classification IN ('journal-wrapper', 'dual-delivery')),
  CHECK (verdict_provenance = 'unverified-channel'),
  CHECK (json_valid(dimensions_json)),
  CHECK (json_valid(verdicts_json))
);

CREATE INDEX inbound_evidence_by_tenant_received
  ON inbound_evidence (tenant_id, received_at DESC);
