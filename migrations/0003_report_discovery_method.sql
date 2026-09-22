ALTER TABLE report
  ADD COLUMN discovery_method TEXT
  CHECK (
    discovery_method IS NULL OR discovery_method IN ('psl', 'treewalk')
  );

CREATE INDEX report_by_tenant_receiver_discovery_method
  ON report (tenant_id, reporter_email, discovery_method, period_end DESC)
  WHERE discovery_method IS NOT NULL;
