PRAGMA foreign_keys = ON;

CREATE TABLE bimi_reporting_evidence (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  policy_domain TEXT NOT NULL,
  namespace TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('available', 'malformed')),
  projection_json TEXT NOT NULL CHECK (
    json_valid(projection_json) AND length(CAST(projection_json AS BLOB)) <= 16384
  ),
  observed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, report_id),
  FOREIGN KEY (tenant_id, report_id)
    REFERENCES report (tenant_id, id)
    ON DELETE CASCADE,
  CHECK (length(policy_domain) BETWEEN 1 AND 253),
  CHECK (length(CAST(namespace AS BLOB)) BETWEEN 1 AND 2048)
) WITHOUT ROWID;

CREATE INDEX bimi_reporting_evidence_by_domain
  ON bimi_reporting_evidence (tenant_id, policy_domain, observed_at DESC, report_id DESC);
