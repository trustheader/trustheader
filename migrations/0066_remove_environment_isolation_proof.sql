PRAGMA foreign_keys = ON;

-- The release workflow deletes the R2 object and row and reads both back as
-- absent before this migration is allowed to run.
DROP TABLE environment_isolation_proof;
