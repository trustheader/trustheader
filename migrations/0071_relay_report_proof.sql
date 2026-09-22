CREATE TABLE relay_report_proof (
  tenant_id TEXT NOT NULL,
  proof_id TEXT NOT NULL,
  send_id TEXT NOT NULL,
  expected_external_report_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, proof_id),
  UNIQUE (tenant_id, send_id),
  UNIQUE (tenant_id, expected_external_report_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, send_id)
    REFERENCES relay_send (tenant_id, send_id) ON DELETE CASCADE
) WITHOUT ROWID;
