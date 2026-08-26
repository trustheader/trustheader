PRAGMA foreign_keys = ON;

-- Chat identities are an explicit bridge to the existing Access identity
-- namespace. The external identity is globally unique: silently accepting
-- one chat user for two tenants would make tenant selection ambiguous.
CREATE TABLE chat_identity (
  tenant_id TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'teams')),
  installation_id TEXT NOT NULL CHECK (length(installation_id) BETWEEN 1 AND 256),
  user_id TEXT NOT NULL CHECK (length(user_id) BETWEEN 1 AND 256),
  access_email TEXT NOT NULL CHECK (length(access_email) BETWEEN 3 AND 320),
  mapped_by TEXT NOT NULL CHECK (length(mapped_by) BETWEEN 1 AND 512),
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, platform, installation_id, user_id),
  UNIQUE (platform, installation_id, user_id),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX chat_identity_by_tenant_state
  ON chat_identity (tenant_id, state, platform, installation_id, user_id);

-- Only tenant-resolved rejections are retained here. Pre-tenant failures stay
-- in the callback audit/telemetry path because the domain contract forbids
-- fabricating tenant ownership. Replay rows are bounded audit evidence; the
-- per-thread Durable Object remains the authoritative idempotency store.
CREATE TABLE chat_security_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('rejection', 'replay')),
  platform TEXT NOT NULL CHECK (platform IN ('slack', 'teams')),
  route_path TEXT NOT NULL CHECK (route_path IN ('/integrations/slack', '/integrations/teams')),
  actor_key TEXT NOT NULL CHECK (length(actor_key) BETWEEN 1 AND 512),
  operation TEXT CHECK (operation IS NULL OR operation IN (
    'query-posture', 'acknowledge-alert', 'approve-change', 'decline-change'
  )),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 128),
  outcome INTEGER NOT NULL CHECK (outcome BETWEEN 100 AND 599),
  replay_key TEXT CHECK (
    replay_key IS NULL OR (
      length(replay_key) = 64 AND replay_key NOT GLOB '*[^0-9a-f]*'
    )
  ),
  occurred_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE,
  CHECK (
    (event_kind = 'replay' AND replay_key IS NOT NULL) OR
    (event_kind = 'rejection' AND replay_key IS NULL)
  )
);

CREATE INDEX chat_security_event_by_expiry
  ON chat_security_event (expires_at, id);

CREATE INDEX chat_security_event_by_tenant_time
  ON chat_security_event (tenant_id, occurred_at DESC, id DESC);

-- The existing audit history is tenant-scoped, but its route check predates
-- the public callback routes. Preserve its rows and indexes while admitting
-- only the two frozen integration paths. Pre-tenant failures use the table
-- above; authenticated callback actions may use audit_event.
CREATE TABLE audit_event_wave28 (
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
  CHECK (
    route_path = '/api/v1' OR route_path LIKE '/api/v1/%' OR
    route_path IN ('/integrations/slack', '/integrations/teams')
  ),
  CHECK (json_valid(path_params_json)),
  CHECK (json_type(path_params_json) = 'object'),
  CHECK (outcome BETWEEN 100 AND 599)
);

INSERT INTO audit_event_wave28 (
  id, tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at
)
SELECT id, tenant_id, actor_key, method, route_path, path_params_json, outcome, occurred_at
FROM audit_event;

DROP TABLE audit_event;
ALTER TABLE audit_event_wave28 RENAME TO audit_event;

CREATE INDEX audit_event_by_tenant_time
  ON audit_event (tenant_id, occurred_at DESC, id DESC);

CREATE INDEX audit_event_by_retention
  ON audit_event (occurred_at, id);
