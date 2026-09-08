-- Deliberately incomplete, count-only observation of extraction rejections.
CREATE TABLE inbound_extraction_rejection_bucket (
  tenant_id TEXT NOT NULL,
  bucket_start TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN (
    'inbound-header-line-too-large',
    'inbound-header-bytes-exceeded',
    'inbound-header-value-too-large',
    'inbound-header-cardinality-exceeded',
    'inbound-non-message-part-too-large',
    'cardinality-budget-exceeded'
  )),
  rejection_count INTEGER NOT NULL CHECK (rejection_count BETWEEN 1 AND 60),
  PRIMARY KEY (tenant_id, bucket_start, reason),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:00.000Z', bucket_start) = bucket_start, 0))
) WITHOUT ROWID;
