ALTER TABLE export_run
  ADD COLUMN claim_token TEXT NOT NULL DEFAULT '';

ALTER TABLE export_artifact
  ADD COLUMN claim_token TEXT NOT NULL DEFAULT '';
