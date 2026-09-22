-- Supports bounded oldest-first expiry without sorting the full evidence table.
CREATE INDEX inbound_evidence_by_received_tenant_evidence
ON inbound_evidence (julianday(received_at), tenant_id, evidence_id);

-- Bounds recount, identity refresh and foreign-key cascade lookups per correspondent.
CREATE INDEX inbound_evidence_by_correspondent_received
ON inbound_evidence (tenant_id, correspondent_sender_domain, julianday(received_at), evidence_id);
