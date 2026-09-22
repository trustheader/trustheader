PRAGMA foreign_keys = ON;

-- This trusted route is setup state, never message-derived evidence. Existing
-- inbound channels intentionally have no row and therefore remain unavailable.
CREATE TABLE inbound_receiving_route (
  tenant_id TEXT NOT NULL PRIMARY KEY,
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
  FOREIGN KEY (tenant_id, receiving_domain)
    REFERENCES monitored_domain (tenant_id, domain)
    ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TRIGGER inbound_receiving_route_requires_active_domain_insert
BEFORE INSERT ON inbound_receiving_route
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

CREATE TRIGGER inbound_receiving_route_requires_active_domain_update
BEFORE UPDATE OF tenant_id, receiving_domain ON inbound_receiving_route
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

-- Deactivation revokes the trusted receiving route. Deleting it prevents a
-- later domain reactivation from silently restoring stale operator setup.
CREATE TRIGGER inbound_receiving_route_revoked_on_domain_deactivation
AFTER UPDATE OF is_active ON monitored_domain
FOR EACH ROW
WHEN OLD.is_active = 1 AND NEW.is_active = 0
BEGIN
  DELETE FROM inbound_receiving_route
   WHERE tenant_id = NEW.tenant_id
     AND receiving_domain = NEW.domain;
END;
