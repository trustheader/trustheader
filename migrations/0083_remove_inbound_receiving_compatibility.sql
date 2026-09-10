PRAGMA foreign_keys = ON;

-- The compatibility horizon covers every deployed Queue delivery leg. The
-- v2 tables are authoritative after it; never guess an attribution while
-- retiring the old singleton storage.
DROP TRIGGER IF EXISTS inbound_receiving_route_revoked_on_domain_deactivation;
DROP TABLE inbound_receiving_route;
DROP TABLE inbound_channel;
