import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const TENANT_FIRST_PRIMARY_KEYS = [
  "alert_channel",
  "alert_delivery_attempt",
  "alert_digest",
  "alert_digest_member",
  "alert_event_acknowledgement",
  "alert_event_channel",
  "bimi_reporting_evidence",
  "chat_identity",
  "correspondent",
  "correspondent_assessment_budget",
  "correspondent_posture",
  "dependency_state",
  "diagnostics_daily_counters",
  "dkim_key_observation",
  "dkim_selector_provenance",
  "dkim_selector_snapshot_history",
  "dmarc_aggregate_arrival",
  "dmarc_failure_report",
  "dns_authorization_cleanup",
  "dns_operation",
  "dns_operation_ledger",
  "domain_change",
  "domain_dns_snapshot",
  "domain_dns_snapshot_record",
  "export_artifact",
  "export_run",
  "export_schedule",
  "failure_report_purge_authorization",
  "failure_report_purge_tombstone",
  "graph_inbound_cursor",
  "hosted_bimi_asset",
  "hosted_spf_portability_bundle",
  "hosted_spf_revision",
  "hosted_spf_target",
  "identity_role",
  "inbound_assessability",
  "inbound_channel_assessability",
  "inbound_channel_v2",
  "inbound_evidence",
  "inbound_extraction_discard_bucket",
  "inbound_extraction_rejection_bucket",
  "inbound_original_receipt",
  "inbound_receiving_route_v2",
  "inbound_signal",
  "ingest_address",
  "lockdown_state",
  "lookalike_finding",
  "monitored_domain",
  "mta_sts_policy",
  "probe_address",
  "probe_result",
  "registration_refresh_outcome",
  "registration_state",
  "relay_credential",
  "relay_report_proof",
  "relay_send",
  "report_authenticity_override",
  "report_authenticity_reason",
  "report_authenticity_replay",
  "report_warning",
  "source",
  "source_decision",
  "source_entity",
  "source_entity_address",
  "source_entity_decision",
  "source_label",
  "spoof_incident",
  "spoof_incident_evidence",
  "spoof_incident_timeline",
  "subdomain_observation",
  "synthetic_triage_resolution",
  "tenant",
];

const GLOBAL_INTEGER_PRIMARY_KEYS = [
  "alert_event",
  "alert_rule",
  "assessment_run",
  "audit_event",
  "chat_security_event",
  "coordinator_failure",
  "dmarc_row",
  "dns_operation_denial",
  "hosted_spf_change",
  "inbound_capture",
  "inbound_capture_disposition",
  "inbound_capture_window",
  "ingest_receipt_event",
  "ingest_triage",
  "mta_sts_policy_version",
  "pending_change_transition",
  "report",
  "source_decision_history",
  "tlsrpt_policy",
];

const TENANT_TABLES_WITHOUT_PRIMARY_KEYS = [
  "alert_rule_evaluation",
  "assessment_finding",
  "dmarc_auth_dkim",
  "dmarc_auth_spf",
  "dmarc_override",
  "tlsrpt_failure",
];

const KEYLESS_TENANT_PARENT = new Map([
  ["alert_rule_evaluation", ["alert_rule", "alert_rule_id"]],
  ["assessment_finding", ["assessment_run", "assessment_run_id"]],
  ["dmarc_auth_dkim", ["dmarc_row", "dmarc_row_id"]],
  ["dmarc_auth_spf", ["dmarc_row", "dmarc_row_id"]],
  ["dmarc_override", ["dmarc_row", "dmarc_row_id"]],
  ["tlsrpt_failure", ["tlsrpt_policy", "tlsrpt_policy_id"]],
]);

const KEYLESS_TENANT_TABLES_QUERY = `
  SELECT m.name AS table_name
  FROM sqlite_schema AS m
  WHERE m.type = 'table'
    AND EXISTS (
      SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'tenant_id'
    )
    AND NOT EXISTS (
      SELECT 1 FROM pragma_table_info(m.name) WHERE pk > 0
    )
  ORDER BY m.name
`;

describe("Wave 19 applied-schema tenant-isolation key shapes", () => {
  it("censuses every tenant-bearing table instead of inferring the shape from examples", () => {
    const database = migratedDatabase();

    try {
      const inventory = tenantKeyInventory(database);

      expect(inventory.tenantFirstPrimaryKeys).toEqual(TENANT_FIRST_PRIMARY_KEYS);
      expect(inventory.globalIntegerPrimaryKeys).toEqual(GLOBAL_INTEGER_PRIMARY_KEYS);
      expect(inventory.withoutPrimaryKeys).toEqual(TENANT_TABLES_WITHOUT_PRIMARY_KEYS);
      expect(
        inventory.tenantFirstPrimaryKeys.length +
          inventory.globalIntegerPrimaryKeys.length +
          inventory.withoutPrimaryKeys.length,
      ).toBe(97);
    } finally {
      closeAndProveTeardown(database);
    }
  });

  it("proves every tenant-bearing keyless table has a tenant-inclusive parent constraint", () => {
    const database = migratedDatabase();

    try {
      const keyless = database
        .prepare(KEYLESS_TENANT_TABLES_QUERY)
        .all()
        .map(({ table_name }) => table_name);

      expect(keyless).toEqual(TENANT_TABLES_WITHOUT_PRIMARY_KEYS);
      for (const table of keyless) {
        const [parentTable, childIdentifier] = KEYLESS_TENANT_PARENT.get(table);
        const foreignKeys = database
          .prepare(`PRAGMA foreign_key_list(${JSON.stringify(table)})`)
          .all();
        const parentConstraint = foreignKeys.filter(
          (foreignKey) => foreignKey.table === parentTable,
        );

        expect(
          parentConstraint.map(({ from, to }) => [from, to]),
          `${table} must bind its parent identifier to the same tenant`,
        ).toEqual([
          ["tenant_id", "tenant_id"],
          [childIdentifier, "id"],
        ]);
        expect(
          foreignKeys.some(
            (foreignKey) =>
              foreignKey.table === "tenant" &&
              foreignKey.from === "tenant_id" &&
              foreignKey.to === "tenant_id",
          ),
          `${table} must also bind directly to tenant`,
        ).toBe(true);
      }
    } finally {
      closeAndProveTeardown(database);
    }
  });

  it("resolves real overlapping domain and sending-address identifiers only inside the caller tenant", () => {
    const database = migratedDatabase();

    try {
      seedTenants(database);
      for (const [tenantId, marker] of [
        ["synthetic-tenant-a", "marker-a"],
        ["synthetic-tenant-b", "marker-b"],
      ]) {
        database
          .prepare(
            `INSERT INTO monitored_domain (
              tenant_id, domain, added_at, ingest_mode, report_token, is_active
            ) VALUES (?, 'shared.example', ?, 'central', ?, 1)`,
          )
          .run(tenantId, marker, `${marker}-token`);
        database
          .prepare(
            `INSERT INTO source (
              tenant_id, ip, ptr, first_seen, last_seen
            ) VALUES (?, 'synthetic-sending-address', ?, '2026-01-01T00:00:00Z',
              '2026-01-01T00:00:00Z')`,
          )
          .run(tenantId, marker);
      }

      expect(
        tenantMarker(
          database,
          "monitored_domain",
          "domain",
          "shared.example",
          "synthetic-tenant-a",
        ),
      ).toBe("marker-a");
      expect(
        tenantMarker(
          database,
          "monitored_domain",
          "domain",
          "shared.example",
          "synthetic-tenant-b",
        ),
      ).toBe("marker-b");
      expect(
        tenantMarker(
          database,
          "source",
          "ip",
          "synthetic-sending-address",
          "synthetic-tenant-a",
          "ptr",
        ),
      ).toBe("marker-a");
      expect(
        tenantMarker(
          database,
          "source",
          "ip",
          "synthetic-sending-address",
          "synthetic-tenant-b",
          "ptr",
        ),
      ).toBe("marker-b");
    } finally {
      closeAndProveTeardown(database);
    }
  });

  it("denies a foreign-real global ID exactly like an absent ID and exposes the composite-child boundary", () => {
    const database = migratedDatabase();

    try {
      seedTenants(database);
      const ruleA = insertRule(database, "synthetic-tenant-a");
      const ruleB = insertRule(database, "synthetic-tenant-b");

      const lookup = database.prepare("SELECT id FROM alert_rule WHERE tenant_id = ? AND id = ?");
      expect(lookup.get("synthetic-tenant-a", ruleB)).toEqual(
        lookup.get("synthetic-tenant-a", 9_999_999),
      );

      database
        .prepare(
          `INSERT INTO alert_rule_evaluation (
            tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at
          ) VALUES ('synthetic-tenant-a', ?, 'domain', 'shared.example',
            '2026-01-01T00:00:00Z')`,
        )
        .run(ruleA);
      const before = database.prepare("SELECT COUNT(*) AS count FROM alert_rule_evaluation").get();

      expect(() =>
        database
          .prepare(
            `INSERT INTO alert_rule_evaluation (
              tenant_id, alert_rule_id, scope_kind, domain, last_evaluated_at
            ) VALUES ('synthetic-tenant-b', ?, 'domain', 'shared.example',
              '2026-01-01T00:00:00Z')`,
          )
          .run(ruleA),
      ).toThrow(/FOREIGN KEY constraint failed/u);
      expect(database.prepare("SELECT COUNT(*) AS count FROM alert_rule_evaluation").get()).toEqual(
        before,
      );
    } finally {
      closeAndProveTeardown(database);
    }
  });
});

function migratedDatabase() {
  const database = new DatabaseSync(":memory:");
  for (const filename of readdirSync("migrations").filter(isSql).sort()) {
    database.exec(readFileSync(`migrations/${filename}`, "utf8"));
  }
  database.exec("PRAGMA foreign_keys = ON");
  return database;
}

function isSql(filename) {
  return filename.endsWith(".sql");
}

function tenantKeyInventory(database) {
  const inventory = {
    tenantFirstPrimaryKeys: [],
    globalIntegerPrimaryKeys: [],
    withoutPrimaryKeys: [],
  };
  const tables = database
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all();

  for (const { name } of tables) {
    const columns = database.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all();
    if (!columns.some((column) => column.name === "tenant_id")) continue;
    const primaryKey = columns
      .filter((column) => column.pk > 0)
      .sort((left, right) => left.pk - right.pk);
    if (primaryKey.length === 0) {
      inventory.withoutPrimaryKeys.push(name);
    } else if (primaryKey[0].name === "tenant_id") {
      inventory.tenantFirstPrimaryKeys.push(name);
    } else if (primaryKey.length === 1 && primaryKey[0].type === "INTEGER") {
      inventory.globalIntegerPrimaryKeys.push(name);
    }
  }
  return inventory;
}

function seedTenants(database) {
  const insert = database.prepare(
    "INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, '2026-01-01T00:00:00Z')",
  );
  insert.run("synthetic-tenant-a", "Synthetic tenant A");
  insert.run("synthetic-tenant-b", "Synthetic tenant B");
}

function tenantMarker(
  database,
  table,
  identifierColumn,
  identifier,
  tenantId,
  marker = "added_at",
) {
  return database
    .prepare(
      `SELECT ${marker} AS marker FROM ${table} WHERE tenant_id = ? AND ${identifierColumn} = ?`,
    )
    .get(tenantId, identifier).marker;
}

function insertRule(database, tenantId) {
  return Number(
    database
      .prepare(
        `INSERT INTO alert_rule (
          tenant_id, rule_type, config_json, is_enabled, created_at, updated_at
        ) VALUES (?, 'new-sender', '{}', 1, '2026-01-01T00:00:00Z',
          '2026-01-01T00:00:00Z')`,
      )
      .run(tenantId).lastInsertRowid,
  );
}

function closeAndProveTeardown(database) {
  database.close();
  expect(() => database.prepare("SELECT 1")).toThrow(/database is not open/u);
}
