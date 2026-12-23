-- Counts first contacts for one receiving channel and day without reading all of its evidence.
CREATE INDEX inbound_evidence_first_contact_by_channel
  ON inbound_evidence (tenant_id, receiving_channel_id, received_at)
  WHERE first_contact = 1;
