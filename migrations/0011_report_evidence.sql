ALTER TABLE report ADD COLUMN raw_size INTEGER
  CHECK (raw_size IS NULL OR raw_size >= 0);
ALTER TABLE report ADD COLUMN sha256 TEXT
  CHECK (
    sha256 IS NULL OR
    (length(sha256) = 64 AND sha256 = lower(sha256))
  );
ALTER TABLE report ADD COLUMN authenticity_envelope_from TEXT;
ALTER TABLE report ADD COLUMN authenticity_spf_aligned INTEGER
  CHECK (
    authenticity_spf_aligned IS NULL OR authenticity_spf_aligned IN (0, 1)
  );
ALTER TABLE report ADD COLUMN authenticity_dkim_aligned INTEGER
  CHECK (
    authenticity_dkim_aligned IS NULL OR authenticity_dkim_aligned IN (0, 1)
  );
ALTER TABLE report ADD COLUMN authenticity_assessed_at TEXT;
ALTER TABLE report ADD COLUMN authenticity_detail TEXT;

CREATE TABLE report_warning (
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  warning_index INTEGER NOT NULL,
  code TEXT NOT NULL,
  path TEXT,
  message TEXT NOT NULL,
  PRIMARY KEY (tenant_id, report_id, warning_index),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id),
  CHECK (warning_index >= 0)
) WITHOUT ROWID;
