import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const initialSchema = readFileSync(
  new URL("../../migrations/0001_initial.sql", import.meta.url),
  "utf8",
);
const migration = readFileSync(
  new URL("../../migrations/0047_bimi_reporting_evidence.sql", import.meta.url),
  "utf8",
);

describe("0047 BIMI reporting evidence migration", () => {
  it("keeps evidence tenant/report scoped and cascades with its report", () => {
    const database = databaseWithMigration();
    try {
      seedTenantAndReports(database);
      insertEvidence(database, "tenant-a", 4701, "example.invalid");

      expect(
        database.prepare("SELECT COUNT(*) AS count FROM bimi_reporting_evidence").get(),
      ).toEqual({
        count: 1,
      });
      expect(() => insertEvidence(database, "tenant-b", 4701, "example.invalid")).toThrow(
        "FOREIGN KEY constraint failed",
      );

      database.prepare("DELETE FROM report WHERE tenant_id = 'tenant-a' AND id = 4701").run();
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM bimi_reporting_evidence").get(),
      ).toEqual({
        count: 0,
      });
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("enforces bounded UTF-8 namespace and projection JSON storage", () => {
    const database = databaseWithMigration();
    try {
      seedTenantAndReports(database);
      expect(() => insertEvidence(database, "tenant-a", 4701, "😀".repeat(600))).toThrow(
        /CHECK constraint failed/u,
      );
      expect(() =>
        insertEvidence(
          database,
          "tenant-a",
          4701,
          "urn:example:bimi",
          JSON.stringify("😀".repeat(5_000)),
        ),
      ).toThrow(/CHECK constraint failed/u);
      expect(() =>
        insertEvidence(database, "tenant-a", 4701, "urn:example:bimi", "not-json"),
      ).toThrow(/CHECK constraint failed/u);
    } finally {
      database.close();
    }
  });
});

function databaseWithMigration() {
  const database = new DatabaseSync(":memory:");
  database.exec(initialSchema);
  database.exec(migration);
  expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  return database;
}

function seedTenantAndReports(database) {
  database.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'Tenant A', '2026-08-26T00:00:00.000Z'),
      ('tenant-b', 'Tenant B', '2026-08-26T00:00:00.000Z');
    INSERT INTO report (
      id, tenant_id, report_type, reporter_org, reporter_email,
      external_report_id, policy_domain, period_start, period_end,
      r2_key, schema_generation, received_at, record_count
    ) VALUES
      (4701, 'tenant-a', 'dmarc-aggregate', 'Synthetic receiver',
       'reports@example.invalid', 'report-4701', 'example.invalid', 1, 2,
       'raw/4701.xml', 'rfc9990', '2026-08-26T00:00:00.000Z', 1),
      (4702, 'tenant-b', 'dmarc-aggregate', 'Synthetic receiver',
       'reports@example.invalid', 'report-4702', 'example.invalid', 1, 2,
       'raw/4702.xml', 'rfc9990', '2026-08-26T00:00:00.000Z', 1);
  `);
}

function insertEvidence(database, tenantId, reportId, namespace, projection = "{}") {
  database
    .prepare(`
      INSERT INTO bimi_reporting_evidence (
        tenant_id, report_id, policy_domain, namespace, status, projection_json, observed_at
      ) VALUES (?, ?, 'example.invalid', ?, 'available', ?, '2026-08-26T00:00:00.000Z')
    `)
    .run(tenantId, reportId, namespace, projection);
}
