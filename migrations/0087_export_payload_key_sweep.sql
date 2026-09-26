ALTER TABLE export_artifact
  ADD COLUMN upload_state TEXT NOT NULL DEFAULT 'complete'
  CHECK (upload_state IN ('pending', 'complete'));

CREATE INDEX IF NOT EXISTS export_artifact_by_r2_key
  ON export_artifact (r2_key);
