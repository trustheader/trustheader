-- The external activity lookup was never a deployed provenance source. The
-- receiving platform instead seals its RFC 8601 verdict into the archived
-- message. Historical activity rows were never ARC-verified and must not be
-- relabelled as cryptographic evidence. Abort if the zero-row deployment
-- premise is false, then make verified ARC receipt the only non-operator
-- provenance accepted. The column is replaced in place because SQLite cannot
-- alter a column CHECK.
CREATE TABLE migration_0060_provenance_guard (
  legacy_activity_rows INTEGER NOT NULL CHECK (legacy_activity_rows = 0)
);

INSERT INTO migration_0060_provenance_guard (legacy_activity_rows)
SELECT COUNT(*)
FROM report
WHERE authenticity_provenance_source = 'email-routing-activity';

DROP TABLE migration_0060_provenance_guard;

DROP TRIGGER report_authenticity_shape_insert;
DROP TRIGGER report_authenticity_shape_update;

ALTER TABLE report
ADD COLUMN authenticity_provenance_source_0060 TEXT
CHECK (
  authenticity_provenance_source_0060 IS NULL OR
  authenticity_provenance_source_0060 IN (
    'arc-sealed-receipt', 'operator-upload'
  )
);

UPDATE report
SET authenticity_provenance_source_0060 = authenticity_provenance_source
WHERE
  authenticity_provenance_source IS NULL OR
  authenticity_provenance_source = 'operator-upload';

ALTER TABLE report DROP COLUMN authenticity_provenance_source;
ALTER TABLE report
RENAME COLUMN authenticity_provenance_source_0060 TO authenticity_provenance_source;

CREATE TRIGGER report_authenticity_shape_insert
BEFORE INSERT ON report
WHEN CASE WHEN (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source IS NULL AND
        NEW.authenticity_provenance_observed_at IS NULL AND
        NEW.authenticity_source_event_id IS NULL
      ) OR (
        NEW.authenticity_provenance_source = 'arc-sealed-receipt' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NOT NULL AND
        trim(NEW.authenticity_source_event_id) <> ''
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
) THEN 0 ELSE 1 END = 1
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;

CREATE TRIGGER report_authenticity_shape_update
BEFORE UPDATE OF
  authenticity_provenance_source,
  authenticity_provenance_observed_at,
  authenticity_source_event_id,
  authenticity_confidence_score,
  authenticity_flagged,
  authenticity_excluded_by_default,
  authenticity_effective_disposition
ON report
WHEN CASE WHEN (
  (
    NEW.authenticity_provenance_source IS NULL AND
    NEW.authenticity_provenance_observed_at IS NULL AND
    NEW.authenticity_source_event_id IS NULL AND
    NEW.authenticity_confidence_score IS NULL AND
    NEW.authenticity_flagged IS NULL AND
    NEW.authenticity_excluded_by_default IS NULL AND
    NEW.authenticity_effective_disposition IS NULL
  ) OR (
    NEW.authenticity_confidence_score IS NOT NULL AND
    NEW.authenticity_flagged IS NOT NULL AND
    NEW.authenticity_excluded_by_default IS NOT NULL AND
    NEW.authenticity_effective_disposition IS NOT NULL AND
    (
      (
        NEW.authenticity_provenance_source IS NULL AND
        NEW.authenticity_provenance_observed_at IS NULL AND
        NEW.authenticity_source_event_id IS NULL
      ) OR (
        NEW.authenticity_provenance_source = 'arc-sealed-receipt' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NOT NULL AND
        trim(NEW.authenticity_source_event_id) <> ''
      ) OR (
        NEW.authenticity_provenance_source = 'operator-upload' AND
        NEW.authenticity_provenance_observed_at IS NOT NULL AND
        NEW.authenticity_source_event_id IS NULL
      )
    )
  )
) THEN 0 ELSE 1 END = 1
BEGIN
  SELECT RAISE(ABORT, 'partial report authenticity shape');
END;
