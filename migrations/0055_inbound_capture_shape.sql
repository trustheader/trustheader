-- Proof RPCs need a short durable lease so concurrent retries cannot both call
-- the provider for one reserved operation. Normal customer operations leave
-- these nullable fields unused.
ALTER TABLE dns_operation ADD COLUMN proof_lease_token TEXT;
ALTER TABLE dns_operation ADD COLUMN proof_lease_expires_at TEXT;

-- Migration 0054 was applied before the storage validator was closed. Capture
-- rows are temporary proof material, so discard any pre-constraint rows rather
-- than treating their unverified JSON as safe evidence.
DELETE FROM inbound_capture;

-- Every persisted member is a bounded structural marker. Header values,
-- identities, unknown members and capture windows longer than one hour fail at
-- the database boundary even if an internal caller bypasses TypeScript checks.
CREATE TRIGGER inbound_capture_shape_on_insert
BEFORE INSERT ON inbound_capture
FOR EACH ROW
WHEN
  NEW.captured_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  OR NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', NEW.captured_at, '+1 hour')
  OR NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour')
  OR COALESCE(json_type(NEW.structure_json), '') <> 'object'
  OR (SELECT count(*) FROM json_each(NEW.structure_json)) <> 5
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json)
     WHERE key NOT IN (
       'outerHeaderNames', 'embeddedHeaderNames', 'wrapper',
       'selectedHeaderBoundary', 'approvedHeaderOrder'
     )
  )
  OR json_extract(NEW.structure_json, '$.approvedHeaderOrder') <> (
    SELECT json_group_array(value)
      FROM (
        SELECT value
          FROM json_each(
            NEW.structure_json,
            CASE json_extract(NEW.structure_json, '$.selectedHeaderBoundary')
              WHEN 'outer' THEN '$.outerHeaderNames'
              ELSE '$.embeddedHeaderNames'
            END
          )
         WHERE value <> 'other-header'
         ORDER BY key
         LIMIT 32
      )
  )
  OR COALESCE(json_type(NEW.structure_json, '$.outerHeaderNames'), '') <> 'array'
  OR COALESCE(json_type(NEW.structure_json, '$.embeddedHeaderNames'), '') NOT IN ('array', 'null')
  OR COALESCE(json_type(NEW.structure_json, '$.approvedHeaderOrder'), '') <> 'array'
  OR COALESCE(json_extract(NEW.structure_json, '$.wrapper'), '') NOT IN ('direct', 'multipart-message-rfc822')
  OR COALESCE(json_extract(NEW.structure_json, '$.selectedHeaderBoundary'), '') NOT IN ('outer', 'embedded')
  OR json_array_length(NEW.structure_json, '$.outerHeaderNames') > 96
  OR (json_type(NEW.structure_json, '$.embeddedHeaderNames') = 'array'
      AND json_array_length(NEW.structure_json, '$.embeddedHeaderNames') > 96)
  OR json_array_length(NEW.structure_json, '$.approvedHeaderOrder') > 32
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json, '$.outerHeaderNames')
     WHERE type <> 'text'
        OR value NOT IN (
          'authentication-results', 'received-spf', 'arc-authentication-results',
          'arc-seal', 'list-id', 'other-header'
        )
  )
  OR (json_type(NEW.structure_json, '$.embeddedHeaderNames') = 'array'
      AND EXISTS (
        SELECT 1 FROM json_each(NEW.structure_json, '$.embeddedHeaderNames')
         WHERE type <> 'text'
            OR value NOT IN (
              'authentication-results', 'received-spf', 'arc-authentication-results',
              'arc-seal', 'list-id', 'other-header'
            )
      ))
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json, '$.approvedHeaderOrder')
     WHERE type <> 'text'
        OR value NOT IN (
          'authentication-results', 'received-spf', 'arc-authentication-results',
          'arc-seal', 'list-id'
        )
  )
  OR (json_extract(NEW.structure_json, '$.wrapper') = 'direct'
      AND (json_extract(NEW.structure_json, '$.selectedHeaderBoundary') <> 'outer'
           OR json_type(NEW.structure_json, '$.embeddedHeaderNames') <> 'null'))
  OR (json_extract(NEW.structure_json, '$.wrapper') = 'multipart-message-rfc822'
      AND (json_extract(NEW.structure_json, '$.selectedHeaderBoundary') <> 'embedded'
           OR json_type(NEW.structure_json, '$.embeddedHeaderNames') <> 'array'))
BEGIN
  SELECT RAISE(ABORT, 'inbound_capture_shape_invalid');
END;

CREATE TRIGGER inbound_capture_shape_on_update
BEFORE UPDATE OF captured_at, expires_at, structure_json ON inbound_capture
FOR EACH ROW
WHEN
  NEW.captured_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  OR NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', NEW.captured_at, '+1 hour')
  OR NEW.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+1 hour')
  OR COALESCE(json_type(NEW.structure_json), '') <> 'object'
  OR (SELECT count(*) FROM json_each(NEW.structure_json)) <> 5
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json)
     WHERE key NOT IN (
       'outerHeaderNames', 'embeddedHeaderNames', 'wrapper',
       'selectedHeaderBoundary', 'approvedHeaderOrder'
     )
  )
  OR json_extract(NEW.structure_json, '$.approvedHeaderOrder') <> (
    SELECT json_group_array(value)
      FROM (
        SELECT value
          FROM json_each(
            NEW.structure_json,
            CASE json_extract(NEW.structure_json, '$.selectedHeaderBoundary')
              WHEN 'outer' THEN '$.outerHeaderNames'
              ELSE '$.embeddedHeaderNames'
            END
          )
         WHERE value <> 'other-header'
         ORDER BY key
         LIMIT 32
      )
  )
  OR COALESCE(json_type(NEW.structure_json, '$.outerHeaderNames'), '') <> 'array'
  OR COALESCE(json_type(NEW.structure_json, '$.embeddedHeaderNames'), '') NOT IN ('array', 'null')
  OR COALESCE(json_type(NEW.structure_json, '$.approvedHeaderOrder'), '') <> 'array'
  OR COALESCE(json_extract(NEW.structure_json, '$.wrapper'), '') NOT IN ('direct', 'multipart-message-rfc822')
  OR COALESCE(json_extract(NEW.structure_json, '$.selectedHeaderBoundary'), '') NOT IN ('outer', 'embedded')
  OR json_array_length(NEW.structure_json, '$.outerHeaderNames') > 96
  OR (json_type(NEW.structure_json, '$.embeddedHeaderNames') = 'array'
      AND json_array_length(NEW.structure_json, '$.embeddedHeaderNames') > 96)
  OR json_array_length(NEW.structure_json, '$.approvedHeaderOrder') > 32
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json, '$.outerHeaderNames')
     WHERE type <> 'text'
        OR value NOT IN (
          'authentication-results', 'received-spf', 'arc-authentication-results',
          'arc-seal', 'list-id', 'other-header'
        )
  )
  OR (json_type(NEW.structure_json, '$.embeddedHeaderNames') = 'array'
      AND EXISTS (
        SELECT 1 FROM json_each(NEW.structure_json, '$.embeddedHeaderNames')
         WHERE type <> 'text'
            OR value NOT IN (
              'authentication-results', 'received-spf', 'arc-authentication-results',
              'arc-seal', 'list-id', 'other-header'
            )
      ))
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json, '$.approvedHeaderOrder')
     WHERE type <> 'text'
        OR value NOT IN (
          'authentication-results', 'received-spf', 'arc-authentication-results',
          'arc-seal', 'list-id'
        )
  )
  OR (json_extract(NEW.structure_json, '$.wrapper') = 'direct'
      AND (json_extract(NEW.structure_json, '$.selectedHeaderBoundary') <> 'outer'
           OR json_type(NEW.structure_json, '$.embeddedHeaderNames') <> 'null'))
  OR (json_extract(NEW.structure_json, '$.wrapper') = 'multipart-message-rfc822'
      AND (json_extract(NEW.structure_json, '$.selectedHeaderBoundary') <> 'embedded'
           OR json_type(NEW.structure_json, '$.embeddedHeaderNames') <> 'array'))
BEGIN
  SELECT RAISE(ABORT, 'inbound_capture_shape_invalid');
END;
