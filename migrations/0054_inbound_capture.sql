PRAGMA foreign_keys = ON;

-- Short-lived, shape-only capture records used solely to derive sanitized
-- provider fixtures. There is no body, subject, address, header value,
-- correspondent, receipt ID, or raw-message reference in this table.
CREATE TABLE inbound_capture (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  structure_json TEXT NOT NULL CHECK (
    length(CAST(structure_json AS BLOB)) <= 4096 AND
    json_valid(structure_json) AND
    json_type(structure_json) = 'object'
  ),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  -- Writers canonicalize both timestamps to ISO UTC before this lexical order check.
  CHECK (
    strftime('%Y-%m-%dT%H:%M:%fZ', captured_at) IS NOT NULL AND
    strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS NOT NULL AND
    strftime('%Y-%m-%dT%H:%M:%fZ', captured_at) = captured_at AND
    strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) = expires_at AND
    expires_at > captured_at
  ),
  UNIQUE (tenant_id, captured_at, structure_json)
);

CREATE INDEX inbound_capture_by_expiry
  ON inbound_capture (expires_at ASC, id ASC);
