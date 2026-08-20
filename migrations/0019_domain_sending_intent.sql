ALTER TABLE monitored_domain
ADD COLUMN intentionally_non_sending INTEGER
  CHECK (intentionally_non_sending IN (0, 1) OR intentionally_non_sending IS NULL);
