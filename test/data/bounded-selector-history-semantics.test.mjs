import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");
const migrationName = "0089_selector_history_bounded_insert.sql";

// The authoritative 0081 expected view retains its full-history computation and
// is an independent oracle, not a restatement of the incremental insert algorithm.
describe("bounded selector history insert semantics", () => {
  it("preserves every authoritative row and the existing projection on upgrade", () => {
    withDatabase((database) => {
      seed(database);
      const snapshots = rows(database, "domain_dns_snapshot");
      const records = rows(database, "domain_dns_snapshot_record");
      const projection = rows(database, "dkim_selector_snapshot_history");
      database.exec(readMigration(migrationName));
      expect(rows(database, "domain_dns_snapshot")).toEqual(snapshots);
      expect(rows(database, "domain_dns_snapshot_record")).toEqual(records);
      expect(rows(database, "dkim_selector_snapshot_history")).toEqual(projection);
      assertHealthy(database);
    });
  });

  it("keeps newest twelve, ties, late arrivals, duplicate answers and legacy selector cohorts", () => {
    withDatabase((database) => {
      seed(database);
      database.exec(readMigration(migrationName));
      for (const [id, observedAt] of [
        ["late-old", "2025-01-01T00:00:00.000Z"],
        ["tie-a", "2026-08-20T00:00:00.000Z"],
        ["tie-z", "2026-08-20T00:00:00.000Z"],
        ["newest", "2026-09-01T00:00:00.000Z"],
      ]) {
        snapshot(database, "tenant-a", "scope.invalid", id, observedAt);
        for (const [selector, kind, type] of [
          ["MAIL", "dkim", "TXT"],
          ["mail", "dkim", "TXT"],
          [" MAIL ", "dkim", "TXT"],
          [" ", "dkim", "TXT"],
          ["cname-only", "dkim", "CNAME"],
          ["not-dkim", "spf", "TXT"],
        ]) {
          record(database, "tenant-a", id, selector, 0, kind, type);
          record(database, "tenant-a", id, selector, 1, kind, type);
          assertHealthy(database);
        }
      }
      const mail = database
        .prepare(
          `SELECT snapshot_id FROM dkim_selector_snapshot_history
           WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid' AND selector_key = 'mail'
           ORDER BY observed_at DESC, snapshot_id DESC`,
        )
        .all()
        .map((row) => row.snapshot_id);
      expect(mail).toHaveLength(12);
      expect(mail.slice(0, 4)).toEqual(["newest", "tie-z", "tie-a", "history-20"]);
      expect(mail).not.toContain("late-old");
    });
  });

  it("retains delete/refill and both-cohort update semantics after incremental inserts", () => {
    withDatabase((database) => {
      seed(database);
      database.exec(readMigration(migrationName));
      snapshot(database, "tenant-a", "scope.invalid", "newest", "2026-09-01T00:00:00.000Z");
      record(database, "tenant-a", "newest", "mail", 0);
      record(database, "tenant-a", "newest", "MAIL", 1);
      assertHealthy(database);
      database.exec(`DELETE FROM domain_dns_snapshot_record
        WHERE tenant_id = 'tenant-a' AND snapshot_id = 'newest' AND selector_key = 'mail'`);
      assertHealthy(database); // The other case-folded answer still owns this snapshot.
      database.exec(`UPDATE domain_dns_snapshot_record SET selector_key = 'dispatch'
        WHERE tenant_id = 'tenant-a' AND snapshot_id = 'newest'`);
      assertHealthy(database); // Removed mail cohort re-admits its thirteenth snapshot.
      database.exec(`UPDATE domain_dns_snapshot_record SET record_type = 'CNAME'
        WHERE tenant_id = 'tenant-a' AND snapshot_id = 'newest'`);
      assertHealthy(database);
      database.exec(`UPDATE domain_dns_snapshot_record SET record_type = 'TXT'
        WHERE tenant_id = 'tenant-a' AND snapshot_id = 'newest'`);
      assertHealthy(database);
      database.exec(`UPDATE domain_dns_snapshot SET observed_at = '2027-01-01T00:00:00.000Z'
        WHERE tenant_id = 'tenant-a' AND id = 'history-1'`);
      assertHealthy(database);
      database.exec(
        `DELETE FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a' AND id = 'history-1'`,
      );
      assertHealthy(database);
      database.exec(
        `DELETE FROM domain_dns_snapshot WHERE tenant_id = 'tenant-a' AND id = 'newest'`,
      );
      assertHealthy(database);
      database.exec(
        `DELETE FROM monitored_domain WHERE tenant_id = 'tenant-a' AND domain = 'scope.invalid'`,
      );
      assertHealthy(database);
      expect(
        database
          .prepare(
            "SELECT count(*) AS count FROM dkim_selector_snapshot_history WHERE tenant_id = 'tenant-b'",
          )
          .get().count,
      ).toBe(12);
    });
  });
});

function withDatabase(check) {
  const database = new DatabaseSync(":memory:");
  try {
    for (const name of readdirSync(migrationsDirectory)
      .filter((name) => name.endsWith(".sql") && name < migrationName)
      .sort()) {
      database.exec(readMigration(name));
    }
    check(database);
  } finally {
    database.close();
  }
}

function readMigration(name) {
  return readFileSync(join(migrationsDirectory, name), "utf8");
}

function rows(database, table) {
  return database.prepare(`SELECT * FROM ${table} ORDER BY tenant_id, 2, 3, 4`).all();
}

function assertHealthy(database) {
  expect(database.prepare("SELECT * FROM dkim_selector_snapshot_history_drift").all()).toEqual([]);
  expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

function seed(database) {
  database.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'Shape A', '2026-01-01T00:00:00.000Z'),
      ('tenant-b', 'Shape B', '2026-01-01T00:00:00.000Z');
    INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active) VALUES
      ('tenant-a', 'scope.invalid', '2026-01-01T00:00:00.000Z', 'central', 'shape-a', 1),
      ('tenant-a', 'other.invalid', '2026-01-01T00:00:00.000Z', 'central', 'shape-other', 1),
      ('tenant-b', 'scope.invalid', '2026-01-01T00:00:00.000Z', 'central', 'shape-b', 1);
  `);
  for (const [tenant, domain] of [
    ["tenant-a", "scope.invalid"],
    ["tenant-a", "other.invalid"],
    ["tenant-b", "scope.invalid"],
  ]) {
    for (let index = 1; index <= 20; index += 1) {
      const id = `${domain === "other.invalid" ? "other" : "history"}-${String(index)}`;
      snapshot(
        database,
        tenant,
        domain,
        id,
        `2026-08-${String(index).padStart(2, "0")}T00:00:00.000Z`,
      );
      record(database, tenant, id, "mail", 0);
    }
  }
  assertHealthy(database);
}

function snapshot(database, tenant, domain, id, observedAt) {
  database
    .prepare(`INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
    VALUES (?, ?, ?, ?, 'scheduled')`)
    .run(tenant, id, domain, observedAt);
}

function record(database, tenant, id, selector, answerIndex, kind = "dkim", type = "TXT") {
  database
    .prepare(`INSERT INTO domain_dns_snapshot_record
    (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
     answer_index, state, value, preference, error_code)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'present', 'shape-only', NULL, NULL)`)
    .run(tenant, id, kind, `${selector}._domainkey.scope.invalid`, type, selector, answerIndex);
}
