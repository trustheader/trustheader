-- Short-lived inbound deduplication metadata. No backfill or change to existing evidence.
CREATE TABLE inbound_original_receipt (
  tenant_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  observation_hmac TEXT NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY (tenant_id, receipt_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (received_at_ms >= 0),
  CHECK (length(observation_hmac) = 64 AND observation_hmac NOT GLOB '*[^0-9a-f]*'),
  CHECK (disposition IN ('pending', 'canonical', 'duplicate'))
) WITHOUT ROWID;

CREATE INDEX inbound_original_receipt_match
  ON inbound_original_receipt (tenant_id, observation_hmac, received_at_ms)
  WHERE disposition = 'canonical';

CREATE INDEX inbound_original_receipt_expiry
  ON inbound_original_receipt (received_at_ms);
