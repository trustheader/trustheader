PRAGMA foreign_keys = ON;

CREATE TABLE hosted_bimi_asset (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  logo_key TEXT,
  certificate_key TEXT,
  logo_sha256 TEXT CHECK (logo_sha256 IS NULL OR length(logo_sha256) = 64),
  certificate_sha256 TEXT CHECK (certificate_sha256 IS NULL OR length(certificate_sha256) = 64),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, domain),
  FOREIGN KEY (tenant_id, domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE,
  CHECK ((logo_key IS NULL) = (logo_sha256 IS NULL)),
  CHECK ((certificate_key IS NULL) = (certificate_sha256 IS NULL))
) WITHOUT ROWID;
