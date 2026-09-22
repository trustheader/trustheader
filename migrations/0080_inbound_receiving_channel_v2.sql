PRAGMA foreign_keys = ON;

-- Expand-only compatibility release. The original singleton tables remain
-- intact so already-deployed consumers can continue to read them; no legacy
-- receiving route is attributed to a new channel here.
CREATE TABLE inbound_channel_v2 (
  tenant_id TEXT NOT NULL,
  channel_id TEXT NOT NULL CHECK (
    length(channel_id) = 32 AND channel_id NOT GLOB '*[^0-9a-f]*'
  ),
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
  PRIMARY KEY (tenant_id, channel_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (
    (receipt_verification_state = 'unverified' AND receipt_observed_at IS NULL) OR
    (receipt_verification_state = 'receipt-observed' AND receipt_observed_at IS NOT NULL)
  )
) WITHOUT ROWID;

-- Each existing trusted address token gets one stable channel ID at migration
-- time. The legacy receiving-route row deliberately remains unattributed.
INSERT INTO inbound_channel_v2 (
  tenant_id, channel_id, opt_in_state, address_token, provider_path,
  receipt_verification_state, enabled_at, receipt_observed_at, updated_at
)
SELECT
  tenant_id, lower(hex(randomblob(16))), opt_in_state, address_token, provider_path,
  receipt_verification_state, enabled_at, receipt_observed_at, updated_at
FROM inbound_channel;

CREATE INDEX inbound_channel_v2_by_enabled
  ON inbound_channel_v2 (opt_in_state, enabled_at DESC);

CREATE TABLE inbound_receiving_route_v2 (
  tenant_id TEXT NOT NULL,
  channel_id TEXT NOT NULL CHECK (
    length(channel_id) = 32 AND channel_id NOT GLOB '*[^0-9a-f]*'
  ),
  receiving_domain TEXT NOT NULL,
  expected_mailbox_domains_json TEXT NOT NULL CHECK (
    json_valid(expected_mailbox_domains_json) AND
    json_type(expected_mailbox_domains_json) = 'array' AND
    json_array_length(expected_mailbox_domains_json) BETWEEN 1 AND 16
  ),
  approved_gateway_domains_json TEXT NOT NULL CHECK (
    json_valid(approved_gateway_domains_json) AND
    json_type(approved_gateway_domains_json) = 'array' AND
    json_array_length(approved_gateway_domains_json) BETWEEN 0 AND 16
  ),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, channel_id),
  FOREIGN KEY (tenant_id, channel_id)
    REFERENCES inbound_channel_v2 (tenant_id, channel_id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, receiving_domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TRIGGER inbound_receiving_route_v2_requires_active_domain_insert
BEFORE INSERT ON inbound_receiving_route_v2
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM monitored_domain
   WHERE tenant_id = NEW.tenant_id
     AND domain = NEW.receiving_domain
     AND is_active = 0
)
BEGIN
  SELECT RAISE(ABORT, 'inbound receiving route requires active monitored domain');
END;

CREATE TRIGGER inbound_receiving_route_v2_requires_active_domain_update
BEFORE UPDATE OF tenant_id, channel_id, receiving_domain ON inbound_receiving_route_v2
FOR EACH ROW
WHEN EXISTS (
  SELECT 1 FROM monitored_domain
   WHERE tenant_id = NEW.tenant_id
     AND domain = NEW.receiving_domain
     AND is_active = 0
)
BEGIN
  SELECT RAISE(ABORT, 'inbound receiving route requires active monitored domain');
END;

CREATE TRIGGER inbound_receiving_route_v2_revoked_on_domain_deactivation
AFTER UPDATE OF is_active ON monitored_domain
FOR EACH ROW
WHEN OLD.is_active = 1 AND NEW.is_active = 0
BEGIN
  DELETE FROM inbound_receiving_route_v2
   WHERE tenant_id = NEW.tenant_id
     AND receiving_domain = NEW.domain;
END;

-- Historical evidence is intentionally unattributed. New Queue producers
-- provide the trusted receiving channel explicitly; no backfill is safe.
ALTER TABLE inbound_evidence ADD COLUMN receiving_channel_id TEXT
  CHECK (receiving_channel_id IS NULL OR (
    length(receiving_channel_id) = 32 AND receiving_channel_id NOT GLOB '*[^0-9a-f]*'
  ));

-- A tenant-global quality snapshot is valid only for the explicit channel
-- that supplied it. Existing snapshots remain NULL and therefore unavailable
-- after this additive migration; they are never attributed retroactively.
ALTER TABLE inbound_assessability ADD COLUMN receiving_channel_id TEXT
  CHECK (receiving_channel_id IS NULL OR (
    length(receiving_channel_id) = 32 AND receiving_channel_id NOT GLOB '*[^0-9a-f]*'
  ));

CREATE INDEX inbound_evidence_by_tenant_receiving_channel
  ON inbound_evidence (tenant_id, receiving_channel_id, received_at DESC)
  WHERE receiving_channel_id IS NOT NULL;

-- ALTER TABLE cannot add a composite foreign key in SQLite. These guards give
-- new non-null evidence the same tenant-inclusive identity invariant while
-- leaving historical NULL attribution untouched.
CREATE TRIGGER inbound_evidence_receiving_channel_requires_owned_channel_insert
BEFORE INSERT ON inbound_evidence
FOR EACH ROW
WHEN NEW.receiving_channel_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM inbound_channel_v2
    WHERE tenant_id = NEW.tenant_id
      AND channel_id = NEW.receiving_channel_id
 )
BEGIN
  SELECT RAISE(ABORT, 'inbound evidence receiving channel must belong to tenant');
END;

CREATE TRIGGER inbound_evidence_receiving_channel_requires_owned_channel_update
BEFORE UPDATE OF tenant_id, receiving_channel_id ON inbound_evidence
FOR EACH ROW
WHEN NEW.receiving_channel_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM inbound_channel_v2
    WHERE tenant_id = NEW.tenant_id
      AND channel_id = NEW.receiving_channel_id
 )
BEGIN
  SELECT RAISE(ABORT, 'inbound evidence receiving channel must belong to tenant');
END;

CREATE TRIGGER inbound_assessability_receiving_channel_requires_owned_channel_insert
BEFORE INSERT ON inbound_assessability
FOR EACH ROW
WHEN NEW.receiving_channel_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM inbound_channel_v2
    WHERE tenant_id = NEW.tenant_id
      AND channel_id = NEW.receiving_channel_id
 )
BEGIN
  SELECT RAISE(ABORT, 'inbound assessability receiving channel must belong to tenant');
END;

CREATE TRIGGER inbound_assessability_receiving_channel_requires_owned_channel_update
BEFORE UPDATE OF tenant_id, receiving_channel_id ON inbound_assessability
FOR EACH ROW
WHEN NEW.receiving_channel_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM inbound_channel_v2
    WHERE tenant_id = NEW.tenant_id
      AND channel_id = NEW.receiving_channel_id
 )
BEGIN
  SELECT RAISE(ABORT, 'inbound assessability receiving channel must belong to tenant');
END;
