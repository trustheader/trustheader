PRAGMA foreign_keys = ON;

CREATE TABLE audit_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  method TEXT NOT NULL,
  route_path TEXT NOT NULL,
  path_params_json TEXT NOT NULL,
  outcome INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (length(actor_key) BETWEEN 1 AND 512),
  CHECK (length(method) BETWEEN 1 AND 16),
  CHECK (method NOT GLOB '*[^A-Z]*'),
  CHECK (route_path = '/api/v1' OR route_path LIKE '/api/v1/%'),
  CHECK (json_valid(path_params_json)),
  CHECK (json_type(path_params_json) = 'object'),
  CHECK (outcome BETWEEN 100 AND 599)
);

CREATE INDEX audit_event_by_tenant_time
  ON audit_event (tenant_id, occurred_at DESC, id DESC);

CREATE INDEX audit_event_by_retention
  ON audit_event (occurred_at, id);
