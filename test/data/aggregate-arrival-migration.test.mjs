import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const migrationsDirectory = join(repositoryRoot, "migrations");

describe("DMARC aggregate arrival migration 0027", () => {
  it("reconstructs an analytics-excluded arrival from a stored report and tenant receipt", () => {
    const database = databaseBefore0027();
    try {
      seedTenantDomainAndReceipt(database);
      database.exec(`
        INSERT INTO report (
          id, tenant_id, report_type, reporter_email, external_report_id,
          policy_domain, period_start, period_end, r2_key, schema_generation,
          received_at, record_count, authenticity_provenance_source,
          authenticity_provenance_observed_at, authenticity_source_event_id,
          authenticity_confidence_score, authenticity_flagged,
          authenticity_excluded_by_default, authenticity_effective_disposition
        ) VALUES (
          2701, 'tenant-a', 'dmarc-aggregate',
          'reports@receiver.example.invalid', 'report-2701',
          'example.invalid', 1, 2, 'raw/one.xml', 'rfc9990',
          '2026-08-23T01:00:00.000Z', 1,
          NULL, NULL, NULL, 50, 1, 1, 'exclude'
        );
      `);

      apply0027(database);

      expect(
        database
          .prepare(
            `SELECT tenant_id, r2_key, policy_domain, received_at, parsed_at
             FROM dmarc_aggregate_arrival`,
          )
          .get(),
      ).toEqual({
        tenant_id: "tenant-a",
        r2_key: "raw/one.xml",
        policy_domain: "example.invalid",
        received_at: "2026-08-23T01:00:00.000Z",
        parsed_at: "2026-08-23T01:01:00.000Z",
      });
    } finally {
      database.close();
    }
  });

  it("enforces tenant receipt and monitored-domain identity on the applied schema", () => {
    const database = appliedDatabase();
    try {
      seedTenantDomainAndReceipt(database);
      database.exec(`
        INSERT INTO dmarc_aggregate_arrival (
          tenant_id, r2_key, policy_domain, received_at, parsed_at
        ) VALUES (
          'tenant-a', 'raw/one.xml', 'example.invalid',
          '2026-08-23T01:00:00.000Z', '2026-08-23T01:01:00.000Z'
        );
      `);

      expect(
        database
          .prepare(
            `SELECT tenant_id, r2_key, policy_domain, received_at, parsed_at
             FROM dmarc_aggregate_arrival`,
          )
          .get(),
      ).toEqual({
        tenant_id: "tenant-a",
        r2_key: "raw/one.xml",
        policy_domain: "example.invalid",
        received_at: "2026-08-23T01:00:00.000Z",
        parsed_at: "2026-08-23T01:01:00.000Z",
      });
      expect(() => insertArrival(database, "raw/missing.xml", "example.invalid")).toThrow(
        "FOREIGN KEY constraint failed",
      );
      expect(() => insertArrival(database, "raw/one.xml", "unmonitored.invalid")).toThrow(
        "FOREIGN KEY constraint failed",
      );
      expect(() => insertArrival(database, "raw/one.xml", "Example.Invalid")).toThrow(
        "CHECK constraint failed",
      );
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("cascades liveness history when its receipt or monitored domain is removed", () => {
    const database = appliedDatabase();
    try {
      seedTenantDomainAndReceipt(database);
      insertArrival(database, "raw/one.xml", "example.invalid");
      database.exec(`DELETE FROM monitored_domain
                     WHERE tenant_id = 'tenant-a' AND domain = 'example.invalid'`);
      expect(
        database.prepare("SELECT COUNT(*) AS rows FROM dmarc_aggregate_arrival").get(),
      ).toEqual({ rows: 0 });
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });
});

function appliedDatabase() {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql"))
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  return database;
}

function databaseBefore0027() {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name < "0027_dmarc_aggregate_arrivals.sql")
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}

function apply0027(database) {
  database.exec(
    readFileSync(join(migrationsDirectory, "0027_dmarc_aggregate_arrivals.sql"), "utf8"),
  );
}

function seedTenantDomainAndReceipt(database) {
  database.exec(`
    INSERT INTO tenant (tenant_id, name, created_at)
    VALUES ('tenant-a', 'Tenant A', '2026-08-23T00:00:00.000Z');
    INSERT INTO monitored_domain (
      tenant_id, domain, added_at, ingest_mode, report_token, is_active,
      intentionally_non_sending, report_expectation_started_at
    ) VALUES (
      'tenant-a', 'example.invalid', '2026-08-23T00:00:00.000Z',
      'per-zone', 'token-a', 1, 0, '2026-08-23T00:00:00.000Z'
    );
    INSERT INTO ingest_receipt_event (
      tenant_id, r2_key, reporter_domain, received_at, parsed_at,
      diagnostics_provenance_category
    ) VALUES (
      'tenant-a', 'raw/one.xml', 'receiver.invalid',
      '2026-08-23T01:00:00.000Z', '2026-08-23T01:01:00.000Z', 'unavailable'
    );
  `);
}

function insertArrival(database, r2Key, domain) {
  database
    .prepare(
      `INSERT INTO dmarc_aggregate_arrival (
         tenant_id, r2_key, policy_domain, received_at, parsed_at
       ) VALUES ('tenant-a', ?1, ?2,
                 '2026-08-23T01:00:00.000Z', '2026-08-23T01:01:00.000Z')`,
    )
    .run(r2Key, domain);
}
