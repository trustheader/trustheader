-- Forward-only closure for capture record structure. Migration 0054 is already applied.
-- Every stored member is a fixed shape marker; values, identities and unknown keys are rejected.
CREATE TRIGGER inbound_capture_shape_on_insert
BEFORE INSERT ON inbound_capture
FOR EACH ROW
WHEN
  COALESCE(json_type(NEW.structure_json), '') <> 'object'
  OR (SELECT count(*) FROM json_each(NEW.structure_json)) <> 5
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json)
     WHERE key NOT IN (
       'outerHeaderNames', 'embeddedHeaderNames', 'wrapper',
       'selectedHeaderBoundary', 'approvedHeaderOrder'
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
  OR (
    SELECT count(*) FROM json_each(NEW.structure_json, '$.approvedHeaderOrder')
  ) <> (
    SELECT count(*)
      FROM json_each(
        NEW.structure_json,
        CASE json_extract(NEW.structure_json, '$.selectedHeaderBoundary')
          WHEN 'outer' THEN '$.outerHeaderNames'
          ELSE '$.embeddedHeaderNames'
        END
      )
     WHERE value IN (
       'authentication-results', 'received-spf', 'arc-authentication-results',
       'arc-seal', 'list-id'
     )
  )
  OR EXISTS (
    WITH expected AS (
      SELECT value, row_number() OVER (ORDER BY CAST(key AS INTEGER)) - 1 AS ordinal
        FROM json_each(
          NEW.structure_json,
          CASE json_extract(NEW.structure_json, '$.selectedHeaderBoundary')
            WHEN 'outer' THEN '$.outerHeaderNames'
            ELSE '$.embeddedHeaderNames'
          END
        )
       WHERE value IN (
         'authentication-results', 'received-spf', 'arc-authentication-results',
         'arc-seal', 'list-id'
       )
    )
    SELECT 1
      FROM json_each(NEW.structure_json, '$.approvedHeaderOrder') AS actual
      JOIN expected ON expected.ordinal = CAST(actual.key AS INTEGER)
     WHERE actual.value <> expected.value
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
BEFORE UPDATE OF structure_json ON inbound_capture
FOR EACH ROW
WHEN
  COALESCE(json_type(NEW.structure_json), '') <> 'object'
  OR (SELECT count(*) FROM json_each(NEW.structure_json)) <> 5
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.structure_json)
     WHERE key NOT IN (
       'outerHeaderNames', 'embeddedHeaderNames', 'wrapper',
       'selectedHeaderBoundary', 'approvedHeaderOrder'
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
  OR (
    SELECT count(*) FROM json_each(NEW.structure_json, '$.approvedHeaderOrder')
  ) <> (
    SELECT count(*)
      FROM json_each(
        NEW.structure_json,
        CASE json_extract(NEW.structure_json, '$.selectedHeaderBoundary')
          WHEN 'outer' THEN '$.outerHeaderNames'
          ELSE '$.embeddedHeaderNames'
        END
      )
     WHERE value IN (
       'authentication-results', 'received-spf', 'arc-authentication-results',
       'arc-seal', 'list-id'
     )
  )
  OR EXISTS (
    WITH expected AS (
      SELECT value, row_number() OVER (ORDER BY CAST(key AS INTEGER)) - 1 AS ordinal
        FROM json_each(
          NEW.structure_json,
          CASE json_extract(NEW.structure_json, '$.selectedHeaderBoundary')
            WHEN 'outer' THEN '$.outerHeaderNames'
            ELSE '$.embeddedHeaderNames'
          END
        )
       WHERE value IN (
         'authentication-results', 'received-spf', 'arc-authentication-results',
         'arc-seal', 'list-id'
       )
    )
    SELECT 1
      FROM json_each(NEW.structure_json, '$.approvedHeaderOrder') AS actual
      JOIN expected ON expected.ordinal = CAST(actual.key AS INTEGER)
     WHERE actual.value <> expected.value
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
