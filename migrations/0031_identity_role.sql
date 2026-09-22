CREATE TABLE identity_role (
  tenant_id TEXT NOT NULL,
  identity_key TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (tenant_id, identity_key),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE
);

CREATE INDEX identity_role_by_tenant_role
  ON identity_role (tenant_id, role, identity_key);
