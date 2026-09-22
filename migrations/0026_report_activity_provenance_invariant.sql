-- Migration 0020 temporarily admitted Email Routing activity provenance without
-- a source event identity. No current production path can produce that shape.
-- Remove the false provenance from historical rows, exclude them from default
-- analytics, and make the contradictory state unrepresentable again.
UPDATE report
SET authenticity_provenance_source = NULL,
    authenticity_provenance_observed_at = NULL,
    authenticity_source_event_id = NULL,
    authenticity_excluded_by_default = 1,
    authenticity_effective_disposition = 'exclude'
WHERE authenticity_provenance_source = 'email-routing-activity'
  AND (
    authenticity_source_event_id IS NULL
    OR trim(authenticity_source_event_id) = ''
  );

DROP TRIGGER report_authenticity_shape_insert;
DROP TRIGGER report_authenticity_shape_update;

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
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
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
        NEW.authenticity_provenance_source = 'email-routing-activity' AND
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
