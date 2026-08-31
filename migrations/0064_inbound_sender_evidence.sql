PRAGMA foreign_keys = ON;

-- Historical correspondent rows predate per-sender evidence and cannot be
-- backfilled without recovering address local parts. Keep those rows NULL;
-- every post-migration writer supplies both 64-character HMAC-SHA256 values.
ALTER TABLE correspondent ADD COLUMN envelope_sender_hmac TEXT
  CHECK (envelope_sender_hmac IS NULL OR (
    length(envelope_sender_hmac) = 64 AND envelope_sender_hmac NOT GLOB '*[^0-9a-f]*'
  ));
ALTER TABLE correspondent ADD COLUMN header_from_hmac TEXT
  CHECK (
    (header_from_hmac IS NULL AND envelope_sender_hmac IS NULL) OR
    (header_from_hmac IS NOT NULL AND envelope_sender_hmac IS NOT NULL AND
     length(header_from_hmac) = 64 AND header_from_hmac NOT GLOB '*[^0-9a-f]*')
  );

ALTER TABLE inbound_evidence ADD COLUMN envelope_sender_hmac TEXT
  CHECK (envelope_sender_hmac IS NULL OR (
    length(envelope_sender_hmac) = 64 AND envelope_sender_hmac NOT GLOB '*[^0-9a-f]*'
  ));
ALTER TABLE inbound_evidence ADD COLUMN header_from_hmac TEXT
  CHECK (
    (header_from_hmac IS NULL AND envelope_sender_hmac IS NULL) OR
    (header_from_hmac IS NOT NULL AND envelope_sender_hmac IS NOT NULL AND
     length(header_from_hmac) = 64 AND header_from_hmac NOT GLOB '*[^0-9a-f]*')
  );
ALTER TABLE inbound_evidence ADD COLUMN display_name_mismatch TEXT NOT NULL
  DEFAULT 'unassessable'
  CHECK (display_name_mismatch IN ('match', 'mismatch', 'no-display-name', 'unassessable'));
ALTER TABLE inbound_evidence ADD COLUMN first_contact INTEGER NOT NULL DEFAULT 0
  CHECK (first_contact IN (0, 1));

CREATE INDEX correspondent_by_tenant_header_from_hmac
  ON correspondent (tenant_id, header_from_hmac)
  WHERE header_from_hmac IS NOT NULL;

-- Evidence retains every mailbox identity observed beneath a sender-domain
-- aggregate, so repeat detection does not depend on the aggregate's latest pair.
CREATE INDEX inbound_evidence_by_tenant_header_from_hmac
  ON inbound_evidence (tenant_id, header_from_hmac)
  WHERE header_from_hmac IS NOT NULL;
