-- Index aggregate report rows in paged record order so each page reads only the requested slice.
CREATE INDEX IF NOT EXISTS dmarc_row_by_tenant_report_count
  ON dmarc_row (tenant_id, report_id, count DESC, id ASC);
