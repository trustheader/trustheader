PRAGMA foreign_keys = ON;

CREATE TABLE inbound_channel (
  tenant_id TEXT NOT NULL PRIMARY KEY,
  opt_in_state TEXT NOT NULL CHECK (opt_in_state IN ('enabled', 'disabled')),
  address_token TEXT NOT NULL UNIQUE CHECK (
    length(address_token) = 48 AND address_token NOT GLOB '*[^0-9a-f]*'
  ),
  provider_path TEXT NOT NULL CHECK (provider_path IN ('microsoft-365', 'google-workspace')),
  receipt_verification_state TEXT NOT NULL CHECK (
    receipt_verification_state IN ('unverified', 'receipt-observed')
  ),
  enabled_at TEXT NOT NULL,
  receipt_observed_at TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (
    (receipt_verification_state = 'unverified' AND receipt_observed_at IS NULL) OR
    (receipt_verification_state = 'receipt-observed' AND receipt_observed_at IS NOT NULL)
  )
) WITHOUT ROWID;

CREATE INDEX inbound_channel_by_enabled
  ON inbound_channel (opt_in_state, enabled_at DESC);
