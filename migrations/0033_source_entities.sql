PRAGMA foreign_keys = OFF;

CREATE TABLE source_entity (
  tenant_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  name TEXT NOT NULL,
  attribution TEXT NOT NULL CHECK (attribution IN (
    'catalogue', 'ptr-base-domain', 'asn-weak', 'unresolved'
  )),
  weak INTEGER NOT NULL CHECK (weak IN (0, 1)),
  proposed_decision TEXT CHECK (proposed_decision IS NULL OR proposed_decision = 'forwarder'),
  decision_conflict TEXT,
  PRIMARY KEY (tenant_id, entity_key),
  FOREIGN KEY (tenant_id) REFERENCES tenant (tenant_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE source_entity_address (
  tenant_id TEXT NOT NULL,
  source_ip TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  PRIMARY KEY (tenant_id, source_ip),
  FOREIGN KEY (tenant_id, source_ip) REFERENCES source (tenant_id, ip) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, entity_key)
    REFERENCES source_entity (tenant_id, entity_key) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE source_entity_decision (
  tenant_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'uncategorized' CHECK (decision IN (
    'uncategorized', 'authorized', 'unauthorized', 'forwarder', 'suspicious'
  )),
  operator_override INTEGER NOT NULL DEFAULT 0 CHECK (operator_override IN (0, 1)),
  decided_at TEXT,
  decided_by TEXT,
  PRIMARY KEY (tenant_id, entity_key),
  FOREIGN KEY (tenant_id, entity_key)
    REFERENCES source_entity (tenant_id, entity_key) ON DELETE CASCADE
) WITHOUT ROWID;

-- Catalogue-attributed addresses can roll up immediately. Every other address
-- starts as an honest unresolved entity; runtime PSL enrichment may promote it
-- without guessing a registrable domain in SQL.
INSERT INTO source_entity (
  tenant_id, entity_key, name, attribution, weak, proposed_decision
)
SELECT
  tenant_id,
  CASE WHEN provider_key IS NULL THEN 'address:' || ip ELSE 'catalogue:' || provider_key END,
  CASE provider_key
    WHEN 'google-workspace' THEN 'Google Workspace'
    WHEN 'microsoft-365' THEN 'Microsoft 365'
    WHEN 'postmark' THEN 'Postmark'
    WHEN 'mimecast' THEN 'Mimecast'
    ELSE COALESCE(provider_key, ip)
  END,
  CASE WHEN provider_key IS NULL THEN 'unresolved' ELSE 'catalogue' END,
  0,
  CASE WHEN MAX(CASE WHEN classification = 'forwarder' THEN 1 ELSE 0 END) = 1
    THEN 'forwarder' ELSE NULL END
FROM source
GROUP BY tenant_id,
  CASE WHEN provider_key IS NULL THEN 'address:' || ip ELSE 'catalogue:' || provider_key END,
  CASE provider_key
    WHEN 'google-workspace' THEN 'Google Workspace'
    WHEN 'microsoft-365' THEN 'Microsoft 365'
    WHEN 'postmark' THEN 'Postmark'
    WHEN 'mimecast' THEN 'Mimecast'
    ELSE COALESCE(provider_key, ip)
  END,
  CASE WHEN provider_key IS NULL THEN 'unresolved' ELSE 'catalogue' END;

INSERT INTO source_entity_address (tenant_id, source_ip, entity_key)
SELECT tenant_id, ip,
  CASE WHEN provider_key IS NULL THEN 'address:' || ip ELSE 'catalogue:' || provider_key END
FROM source;

INSERT INTO source_entity_decision (
  tenant_id, entity_key, decision, operator_override, decided_at, decided_by
)
SELECT
  address.tenant_id,
  address.entity_key,
  CASE WHEN COUNT(DISTINCT legacy.decision) = 1 THEN
    CASE MIN(legacy.decision)
      WHEN 'approved' THEN 'authorized'
      WHEN 'third-party' THEN 'forwarder'
      WHEN 'unauthorized' THEN 'unauthorized'
      ELSE 'uncategorized'
    END
    ELSE 'uncategorized'
  END,
  CASE WHEN COUNT(DISTINCT legacy.decision) = 1 AND MIN(legacy.decision) <> 'unreviewed'
    THEN 1 ELSE 0 END,
  MAX(legacy.decided_at),
  CASE WHEN COUNT(DISTINCT legacy.decided_by) = 1 THEN MIN(legacy.decided_by)
    ELSE 'migration-rollup' END
FROM source_decision AS legacy
INNER JOIN source_entity_address AS address
  ON address.tenant_id = legacy.tenant_id AND address.source_ip = legacy.source_ip
GROUP BY address.tenant_id, address.entity_key;

UPDATE source_entity
SET decision_conflict = 'Existing per-address decisions disagree; review the retained address decisions.'
WHERE EXISTS (
  SELECT 1
  FROM source_entity_address AS address
  INNER JOIN source_decision AS legacy
    ON legacy.tenant_id = address.tenant_id AND legacy.source_ip = address.source_ip
  WHERE address.tenant_id = source_entity.tenant_id
    AND address.entity_key = source_entity.entity_key
  GROUP BY address.tenant_id, address.entity_key
  HAVING COUNT(DISTINCT legacy.decision) > 1
);

CREATE INDEX source_entity_address_by_tenant_entity
  ON source_entity_address (tenant_id, entity_key, source_ip);
CREATE INDEX source_entity_decision_by_tenant_decision
  ON source_entity_decision (tenant_id, decision, entity_key);

PRAGMA foreign_keys = ON;
