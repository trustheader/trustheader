-- The initial baseline is deliberately repeatable: D1 normally records applied
-- migrations, while repeatability keeps local recovery and test setup safe.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenant (
  tenant_id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS monitored_domain (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  added_at TEXT NOT NULL,
  ingest_mode TEXT NOT NULL,
  report_token TEXT NOT NULL,
  is_active INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, domain),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE TABLE IF NOT EXISTS report (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  report_type TEXT NOT NULL,
  reporter_org TEXT,
  reporter_email TEXT NOT NULL,
  external_report_id TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  schema_generation TEXT NOT NULL,
  received_at TEXT NOT NULL,
  record_count INTEGER NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, reporter_email, external_report_id, period_start, period_end),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE TABLE IF NOT EXISTS dmarc_row (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  source_ip TEXT NOT NULL,
  count INTEGER NOT NULL,
  disposition TEXT NOT NULL,
  dkim_evaluated TEXT NOT NULL,
  spf_evaluated TEXT NOT NULL,
  header_from TEXT NOT NULL,
  envelope_from TEXT,
  envelope_to TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS dmarc_auth_dkim (
  tenant_id TEXT NOT NULL,
  dmarc_row_id INTEGER NOT NULL,
  domain TEXT NOT NULL,
  selector TEXT,
  result TEXT NOT NULL,
  human_result TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, dmarc_row_id) REFERENCES dmarc_row (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS dmarc_auth_spf (
  tenant_id TEXT NOT NULL,
  dmarc_row_id INTEGER NOT NULL,
  domain TEXT NOT NULL,
  scope TEXT NOT NULL,
  result TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, dmarc_row_id) REFERENCES dmarc_row (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS dmarc_override (
  tenant_id TEXT NOT NULL,
  dmarc_row_id INTEGER NOT NULL,
  reason_type TEXT NOT NULL,
  comment TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, dmarc_row_id) REFERENCES dmarc_row (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS tlsrpt_policy (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  policy_type TEXT NOT NULL,
  policy_domain TEXT NOT NULL,
  mx_host TEXT,
  success_count INTEGER NOT NULL,
  failure_count INTEGER NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS tlsrpt_failure (
  tenant_id TEXT NOT NULL,
  tlsrpt_policy_id INTEGER NOT NULL,
  result_type TEXT NOT NULL,
  sending_mta_ip TEXT,
  receiving_mx_hostname TEXT,
  receiving_mx_helo TEXT,
  receiving_ip TEXT,
  failed_session_count INTEGER NOT NULL,
  additional_information TEXT,
  failure_reason_code TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, tlsrpt_policy_id) REFERENCES tlsrpt_policy (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS source (
  tenant_id TEXT NOT NULL,
  ip TEXT NOT NULL,
  ptr TEXT,
  fcrdns_ok INTEGER,
  asn INTEGER,
  as_org TEXT,
  provider_key TEXT,
  classification TEXT,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  PRIMARY KEY (tenant_id, ip),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE TABLE IF NOT EXISTS source_label (
  tenant_id TEXT NOT NULL,
  source_ip TEXT NOT NULL,
  label TEXT NOT NULL,
  note TEXT,
  is_approved INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, source_ip, label),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, source_ip) REFERENCES source (tenant_id, ip)
);

CREATE TABLE IF NOT EXISTS assessment_run (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  score REAL,
  grade TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE TABLE IF NOT EXISTS assessment_finding (
  tenant_id TEXT NOT NULL,
  assessment_run_id INTEGER NOT NULL,
  check_id TEXT NOT NULL,
  status TEXT NOT NULL,
  severity TEXT NOT NULL,
  observed TEXT,
  expected TEXT,
  detail TEXT,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, assessment_run_id) REFERENCES assessment_run (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS mta_sts_policy (
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  mx_patterns TEXT NOT NULL,
  max_age INTEGER NOT NULL,
  published_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, domain),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE TABLE IF NOT EXISTS alert_rule (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  rule_type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  is_enabled INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id)
);

CREATE TABLE IF NOT EXISTS alert_event (
  id INTEGER PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  alert_rule_id INTEGER NOT NULL,
  domain TEXT NOT NULL,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id),
  FOREIGN KEY (tenant_id, alert_rule_id) REFERENCES alert_rule (tenant_id, id)
);

-- Dashboard report pages filter by tenant and policy domain, then page newest first.
CREATE INDEX IF NOT EXISTS report_by_tenant_domain_received_at
  ON report (tenant_id, policy_domain, received_at DESC);
-- The all-reports view pages newest reports within one tenant without scanning history.
CREATE INDEX IF NOT EXISTS report_by_tenant_received_at
  ON report (tenant_id, received_at DESC);
-- Report detail loads its DMARC rows by parent report without scanning other reports.
CREATE INDEX IF NOT EXISTS dmarc_row_by_tenant_report
  ON dmarc_row (tenant_id, report_id);
-- DMARC row detail loads repeatable DKIM results by parent row without a child-table scan.
CREATE INDEX IF NOT EXISTS dmarc_auth_dkim_by_tenant_row
  ON dmarc_auth_dkim (tenant_id, dmarc_row_id);
-- DMARC row detail loads repeatable SPF results by parent row without a child-table scan.
CREATE INDEX IF NOT EXISTS dmarc_auth_spf_by_tenant_row
  ON dmarc_auth_spf (tenant_id, dmarc_row_id);
-- DMARC row detail loads override reasons by parent row without a child-table scan.
CREATE INDEX IF NOT EXISTS dmarc_override_by_tenant_row
  ON dmarc_override (tenant_id, dmarc_row_id);
-- Source drill-down resolves a tenant's observed rows for one IP without a full detail scan.
CREATE INDEX IF NOT EXISTS dmarc_row_by_tenant_source_ip
  ON dmarc_row (tenant_id, source_ip);
-- TLS-RPT report detail loads policies by parent report without scanning other reports.
CREATE INDEX IF NOT EXISTS tlsrpt_policy_by_tenant_report
  ON tlsrpt_policy (tenant_id, report_id);
-- TLS-RPT policy detail loads failures by parent policy without a child-table scan.
CREATE INDEX IF NOT EXISTS tlsrpt_failure_by_tenant_policy
  ON tlsrpt_failure (tenant_id, tlsrpt_policy_id);
-- Source inventory pages a tenant's newest observations without scanning its full cache.
CREATE INDEX IF NOT EXISTS source_by_tenant_last_seen
  ON source (tenant_id, last_seen DESC);
-- Assessment history filters a domain and pages its newest runs.
CREATE INDEX IF NOT EXISTS assessment_run_by_tenant_domain_started_at
  ON assessment_run (tenant_id, domain, started_at DESC);
-- An assessment result loads its findings by parent run without scanning prior runs.
CREATE INDEX IF NOT EXISTS assessment_finding_by_tenant_run
  ON assessment_finding (tenant_id, assessment_run_id);
-- Alert history filters a domain and pages newest events for that tenant.
CREATE INDEX IF NOT EXISTS alert_event_by_tenant_domain_created_at
  ON alert_event (tenant_id, domain, created_at DESC);
-- Alert delivery retry and rule detail load events by their tenant-scoped parent rule.
CREATE INDEX IF NOT EXISTS alert_event_by_tenant_rule
  ON alert_event (tenant_id, alert_rule_id);

-- A single-tenant deployment starts here. The conflict target makes repeated application safe.
INSERT INTO tenant (tenant_id, name, created_at)
VALUES ('default', 'Default tenant', CURRENT_TIMESTAMP)
ON CONFLICT (tenant_id) DO NOTHING;
