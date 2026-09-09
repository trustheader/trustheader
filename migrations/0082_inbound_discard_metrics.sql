-- Count-only discarded-byte observations. The request body and all other
-- sender-controlled values remain outside this table.
-- Canonical-equivalent discard budget volume, not actual wire bytes.
-- The maximum cap + 1 value is a saturated over-cap rejection sentinel.
CREATE TABLE inbound_extraction_discard_bucket (
  tenant_id TEXT NOT NULL,
  bucket_start TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN (
    'extracted',
    'inbound-header-line-too-large',
    'inbound-header-bytes-exceeded',
    'inbound-header-value-too-large',
    'inbound-header-cardinality-exceeded',
    'inbound-non-message-part-too-large',
    'inbound-discard-bytes-exceeded',
    'cardinality-budget-exceeded'
  )),
  message_count INTEGER NOT NULL CHECK (message_count BETWEEN 1 AND 60),
  discarded_byte_sum INTEGER NOT NULL CHECK (
    discarded_byte_sum BETWEEN 1 AND 60 * (8 * 1024 * 1024 + 1)
  ),
  discarded_byte_max INTEGER NOT NULL CHECK (
    discarded_byte_max BETWEEN 1 AND (8 * 1024 * 1024 + 1)
  ),
  under_64k_count INTEGER NOT NULL CHECK (under_64k_count BETWEEN 0 AND 60),
  under_256k_count INTEGER NOT NULL CHECK (under_256k_count BETWEEN 0 AND 60),
  under_1m_count INTEGER NOT NULL CHECK (under_1m_count BETWEEN 0 AND 60),
  under_4m_count INTEGER NOT NULL CHECK (under_4m_count BETWEEN 0 AND 60),
  under_8m_count INTEGER NOT NULL CHECK (under_8m_count BETWEEN 0 AND 60),
  at_or_over_8m_count INTEGER NOT NULL CHECK (at_or_over_8m_count BETWEEN 0 AND 60),
  PRIMARY KEY (tenant_id, bucket_start, reason),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (under_64k_count + under_256k_count + under_1m_count +
    under_4m_count + under_8m_count + at_or_over_8m_count = message_count),
  CHECK (discarded_byte_max <= discarded_byte_sum),
  CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:00.000Z', bucket_start) = bucket_start, 0))
) WITHOUT ROWID;

-- SQLite does not support altering a table-owned CHECK constraint. Rebuild
-- the existing count-only rejection table and copy every historical row.
CREATE TABLE inbound_extraction_rejection_bucket_replacement (
  tenant_id TEXT NOT NULL,
  bucket_start TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN (
    'inbound-header-line-too-large',
    'inbound-header-bytes-exceeded',
    'inbound-header-value-too-large',
    'inbound-header-cardinality-exceeded',
    'inbound-non-message-part-too-large',
    'inbound-discard-bytes-exceeded',
    'cardinality-budget-exceeded'
  )),
  rejection_count INTEGER NOT NULL CHECK (rejection_count BETWEEN 1 AND 60),
  PRIMARY KEY (tenant_id, bucket_start, reason),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (coalesce(strftime('%Y-%m-%dT%H:%M:00.000Z', bucket_start) = bucket_start, 0))
) WITHOUT ROWID;

INSERT INTO inbound_extraction_rejection_bucket_replacement (
  tenant_id, bucket_start, reason, rejection_count
)
SELECT tenant_id, bucket_start, reason, rejection_count
FROM inbound_extraction_rejection_bucket;

DROP TABLE inbound_extraction_rejection_bucket;
ALTER TABLE inbound_extraction_rejection_bucket_replacement
  RENAME TO inbound_extraction_rejection_bucket;
