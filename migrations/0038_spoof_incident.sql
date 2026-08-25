PRAGMA foreign_keys = ON;

CREATE TABLE spoof_incident (
  tenant_id TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  source_ip TEXT NOT NULL,
  source_network TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'investigating', 'mitigated', 'resolved')),
  opened_at TEXT NOT NULL,
  last_observed_at TEXT NOT NULL,
  resolution TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (tenant_id, incident_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, source_ip) REFERENCES source (tenant_id, ip) ON DELETE CASCADE,
  CHECK (resolution IS NULL OR length(trim(resolution)) > 0)
) WITHOUT ROWID;

CREATE TABLE spoof_incident_evidence (
  tenant_id TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  observation_key TEXT NOT NULL,
  report_id INTEGER NOT NULL,
  source_ip TEXT NOT NULL,
  source_network TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  volume INTEGER NOT NULL CHECK (volume > 0),
  verdict TEXT NOT NULL,
  verdict_quality TEXT NOT NULL CHECK (verdict_quality IN ('observed', 'inferred', 'unknown')),
  policy_domain TEXT NOT NULL,
  recipient_domain TEXT,
  reporter_org TEXT NOT NULL,
  report_period_start TEXT NOT NULL,
  report_period_end TEXT NOT NULL,
  PRIMARY KEY (tenant_id, observation_key),
  FOREIGN KEY (tenant_id, incident_id)
    REFERENCES spoof_incident (tenant_id, incident_id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, report_id) REFERENCES report (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, source_ip) REFERENCES source (tenant_id, ip) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE spoof_incident_timeline (
  tenant_id TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('opened', 'observation', 'status', 'note', 'resolution')),
  occurred_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  PRIMARY KEY (tenant_id, incident_id, event_id),
  FOREIGN KEY (tenant_id, incident_id)
    REFERENCES spoof_incident (tenant_id, incident_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX spoof_incident_cluster_lookup
  ON spoof_incident (tenant_id, source_ip, source_network, last_observed_at DESC);

CREATE INDEX spoof_incident_status_lookup
  ON spoof_incident (tenant_id, status, last_observed_at DESC);

CREATE INDEX spoof_incident_evidence_by_incident
  ON spoof_incident_evidence (tenant_id, incident_id, observed_at, observation_key);

CREATE INDEX spoof_incident_timeline_by_incident
  ON spoof_incident_timeline (tenant_id, incident_id, occurred_at, event_id);
