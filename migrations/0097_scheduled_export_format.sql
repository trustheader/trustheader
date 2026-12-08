-- NULL preserves the four-format bundle for schedules created before this migration.
ALTER TABLE export_schedule ADD COLUMN output_format TEXT
  CHECK (output_format IN ('technical', 'stakeholder', 'csv', 'json'));
