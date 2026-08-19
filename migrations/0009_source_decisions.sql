CREATE TABLE source_decision (
  tenant_id TEXT NOT NULL,
  source_ip TEXT NOT NULL,
  decision TEXT NOT NULL,
  tags TEXT NOT NULL,
  note TEXT,
  muted_until TEXT,
  forwarding_verdict TEXT,
  decided_at TEXT NOT NULL,
  decided_by TEXT NOT NULL,
  PRIMARY KEY (tenant_id, source_ip),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, source_ip) REFERENCES source (tenant_id, ip),
  CHECK (
    decision IN ('unreviewed', 'approved', 'third-party', 'unauthorized')
  ),
  CHECK (
    forwarding_verdict IS NULL OR
    forwarding_verdict IN ('confirmed', 'rejected')
  )
);

CREATE TABLE source_decision_history (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  source_ip TEXT NOT NULL,
  at TEXT NOT NULL,
  by_identity TEXT NOT NULL,
  from_decision TEXT NOT NULL,
  to_decision TEXT NOT NULL,
  tags_added TEXT NOT NULL,
  tags_removed TEXT NOT NULL,
  note_changed INTEGER NOT NULL,
  muted_until TEXT,
  forwarding_verdict TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, source_ip) REFERENCES source (tenant_id, ip),
  CHECK (
    from_decision IN ('unreviewed', 'approved', 'third-party', 'unauthorized')
  ),
  CHECK (
    to_decision IN ('unreviewed', 'approved', 'third-party', 'unauthorized')
  ),
  CHECK (note_changed IN (0, 1)),
  CHECK (
    forwarding_verdict IS NULL OR
    forwarding_verdict IN ('confirmed', 'rejected')
  )
);

CREATE INDEX source_decision_history_by_tenant_source_at
  ON source_decision_history (tenant_id, source_ip, at DESC, id DESC);
