-- Mature webhook delivery metadata. Existing channel targets are already
-- credentials in D1; custom header values follow the same storage boundary and
-- are never returned by the authenticated API.
ALTER TABLE alert_channel ADD COLUMN custom_headers_json TEXT NOT NULL DEFAULT '[]'
  CHECK (
    json_valid(custom_headers_json) AND
    json_type(custom_headers_json) = 'array'
  );

-- Historical attempts remain readable with a null key. Every integrated
-- webhook write after this migration supplies the stable notification key.
ALTER TABLE alert_delivery_attempt ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX alert_delivery_attempt_idempotent_chain
  ON alert_delivery_attempt (
    tenant_id, channel_id, idempotency_key, attempt_number
  )
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX alert_delivery_attempt_by_tenant_channel_at
  ON alert_delivery_attempt (tenant_id, channel_id, at DESC);
