import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");
const maintenanceMigration = "0081_selector_history_maintenance.sql";

describe("selector history maintenance", () => {
  it("re-admits the thirteenth authoritative snapshot after deleting the newest snapshot", () => {
    const database = populatedDatabase();
    try {
      database
        .prepare("DELETE FROM domain_dns_snapshot WHERE tenant_id = ? AND id = ?")
        .run("tenant-a", "mail-13");

      expect(projectionRows(database, "tenant-a", "scope.invalid")).toEqual(
        authoritativeRows(database, "tenant-a", "scope.invalid"),
      );
      expect(snapshotIds(database, "tenant-a", "scope.invalid", "mail")).toEqual([
        "mail-1",
        "mail-2",
        "mail-3",
        "mail-4",
        "mail-5",
        "mail-6",
        "mail-7",
        "mail-8",
        "mail-9",
        "mail-10",
        "mail-11",
        "mail-12",
      ]);
      expect(snapshotIds(database, "tenant-a", "scope.invalid", " mail ")).toEqual(["mail-padded"]);
      expect(projectionRows(database, "tenant-b", "scope.invalid")).toEqual(
        authoritativeRows(database, "tenant-b", "scope.invalid"),
      );
    } finally {
      database.close();
    }
  });

  it("re-indexes both selector cohorts when a record selector key changes", () => {
    const database = populatedDatabase();
    try {
      database
        .prepare(
          `UPDATE domain_dns_snapshot_record
           SET selector_key = 'dispatch', lookup_name = 'dispatch._domainkey.scope.invalid'
           WHERE tenant_id = ? AND snapshot_id = ? AND selector_key = ?`,
        )
        .run("tenant-a", "mail-13", "mail");

      expect(projectionRows(database, "tenant-a", "scope.invalid")).toEqual(
        authoritativeRows(database, "tenant-a", "scope.invalid"),
      );
      expect(snapshotIds(database, "tenant-a", "scope.invalid", "mail")).toHaveLength(12);
      expect(snapshotIds(database, "tenant-a", "scope.invalid", "dispatch")).toEqual(["mail-13"]);
    } finally {
      database.close();
    }
  });

  it("re-indexes history ordering when a snapshot observation timestamp changes", () => {
    const database = populatedDatabase();
    try {
      database
        .prepare("UPDATE domain_dns_snapshot SET observed_at = ? WHERE tenant_id = ? AND id = ?")
        .run("2026-09-01T00:00:00.000Z", "tenant-a", "mail-1");

      expect(projectionRows(database, "tenant-a", "scope.invalid")).toEqual(
        authoritativeRows(database, "tenant-a", "scope.invalid"),
      );
      expect(snapshotIds(database, "tenant-a", "scope.invalid", "mail")).toContain("mail-1");
      expect(snapshotIds(database, "tenant-a", "scope.invalid", "mail")).not.toContain("mail-2");
    } finally {
      database.close();
    }
  });

  it("reports a manually damaged projection as drift", () => {
    const database = populatedDatabase();
    try {
      expect(() => assertProjectionHealthy(database)).not.toThrow();
      database
        .prepare(
          `DELETE FROM dkim_selector_snapshot_history
           WHERE tenant_id = ? AND domain = ? AND selector_key = ? AND snapshot_id = ?`,
        )
        .run("tenant-a", "scope.invalid", "mail", "mail-13");

      expect(() => assertProjectionHealthy(database)).toThrow(
        "Selector history projection drift: missing=1 unexpected=0.",
      );
    } finally {
      database.close();
    }
  });

  it("rewrites only the affected newest-twelve selector cohort on insert", () => {
    const broadDatabase = populatedDatabase();
    const targetedDatabase = populatedDatabase();
    try {
      populateAuxiliaryCohorts(broadDatabase);
      populateAuxiliaryCohorts(targetedDatabase);
      installBroadInsertTrigger(broadDatabase);
      const broadBeforeRows = historyRowCount(broadDatabase, "tenant-a", "scope.invalid");
      const targetedBeforeRows = historyRowCount(targetedDatabase, "tenant-a", "scope.invalid");
      const broadBeforeChanges = totalChanges(broadDatabase);
      const targetedBeforeChanges = totalChanges(targetedDatabase);

      insertSnapshot(broadDatabase, "tenant-a", "mail-14", 21, "mail");
      insertSnapshot(targetedDatabase, "tenant-a", "mail-14", 21, "mail");

      expect(broadBeforeRows).toBe(301);
      expect(targetedBeforeRows).toBe(301);
      expect(historyRowCount(broadDatabase, "tenant-a", "scope.invalid")).toBe(301);
      expect(historyRowCount(targetedDatabase, "tenant-a", "scope.invalid")).toBe(301);
      expect(totalChanges(broadDatabase) - broadBeforeChanges).toBe(604);
      expect(totalChanges(targetedDatabase) - targetedBeforeChanges).toBe(26);
      expect(projectionRows(targetedDatabase, "tenant-a", "scope.invalid")).toEqual(
        authoritativeRows(targetedDatabase, "tenant-a", "scope.invalid"),
      );
    } finally {
      broadDatabase.close();
      targetedDatabase.close();
    }
  });
});

function populatedDatabase() {
  const database = new DatabaseSync(":memory:");
  for (const name of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= maintenanceMigration)
    .sort()) {
    database.exec(readMigration(name));
  }
  database.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'Tenant A', '2026-01-01T00:00:00.000Z'),
      ('tenant-b', 'Tenant B', '2026-01-01T00:00:00.000Z');
    INSERT INTO monitored_domain
      (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
    VALUES
      ('tenant-a', 'scope.invalid', '2026-01-01T00:00:00.000Z', 'central', 'token-a', 1),
      ('tenant-b', 'scope.invalid', '2026-01-01T00:00:00.000Z', 'central', 'token-b', 1);
  `);
  for (let index = 1; index <= 13; index += 1) {
    insertSnapshot(database, "tenant-a", `mail-${String(index)}`, index, "mail");
  }
  insertSnapshot(database, "tenant-a", "mail-padded", 20, " MAIL ");
  insertSnapshot(database, "tenant-b", "mail-1", 1, "mail");
  return database;
}

function readMigration(name) {
  return readFileSync(join(migrationsDirectory, name), "utf8");
}

function insertSnapshot(database, tenantId, snapshotId, day, selectorKey) {
  const observedAt = `2026-08-${String(day).padStart(2, "0")}T00:00:00.000Z`;
  database
    .prepare(
      `INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
       VALUES (?, ?, 'scope.invalid', ?, 'scheduled')`,
    )
    .run(tenantId, snapshotId, observedAt);
  database
    .prepare(
      `INSERT INTO domain_dns_snapshot_record
       (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
        answer_index, state, value, preference, error_code)
       VALUES (?, ?, 'dkim', ?, 'TXT', ?, 0, 'present', 'shape-only', NULL, NULL)`,
    )
    .run(tenantId, snapshotId, `${selectorKey}._domainkey.scope.invalid`, selectorKey);
}

function populateAuxiliaryCohorts(database) {
  for (let selectorIndex = 1; selectorIndex <= 24; selectorIndex += 1) {
    const selector = `aux-${String(selectorIndex)}`;
    for (let snapshotIndex = 1; snapshotIndex <= 13; snapshotIndex += 1) {
      insertSnapshot(
        database,
        "tenant-a",
        `${selector}-${String(snapshotIndex)}`,
        snapshotIndex,
        selector,
      );
    }
  }
}

function installBroadInsertTrigger(database) {
  database.exec(`
    DROP TRIGGER dkim_selector_snapshot_history_insert;
    CREATE TRIGGER dkim_selector_snapshot_history_insert
    AFTER INSERT ON domain_dns_snapshot_record
    WHEN NEW.record_kind = 'dkim'
      AND NEW.record_type = 'TXT'
      AND trim(NEW.selector_key) <> ''
    BEGIN
      DELETE FROM dkim_selector_snapshot_history
      WHERE tenant_id = NEW.tenant_id
        AND domain = (
          SELECT domain FROM domain_dns_snapshot
          WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
        );
      INSERT OR IGNORE INTO dkim_selector_snapshot_history
        (tenant_id, domain, selector_key, snapshot_id, observed_at)
      SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
      FROM dkim_selector_snapshot_history_expected
      WHERE tenant_id = NEW.tenant_id
        AND domain = (
          SELECT domain FROM domain_dns_snapshot
          WHERE tenant_id = NEW.tenant_id AND id = NEW.snapshot_id
        );
    END;
  `);
}

function authoritativeRows(database, tenantId, domain) {
  return database
    .prepare(
      `WITH snapshots AS (
         SELECT DISTINCT
           snapshot.tenant_id,
           snapshot.domain,
           lower(record.selector_key) AS selector_key,
           snapshot.id AS snapshot_id,
           snapshot.observed_at
         FROM domain_dns_snapshot AS snapshot
         INNER JOIN domain_dns_snapshot_record AS record
           ON record.tenant_id = snapshot.tenant_id AND record.snapshot_id = snapshot.id
         WHERE snapshot.tenant_id = ? AND snapshot.domain = ?
           AND record.record_kind = 'dkim' AND record.record_type = 'TXT'
           AND trim(record.selector_key) <> ''
       ), ranked AS (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY tenant_id, domain, selector_key
           ORDER BY observed_at DESC, snapshot_id DESC
         ) AS history_rank
         FROM snapshots
       )
       SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
       FROM ranked WHERE history_rank <= 12
       ORDER BY selector_key, observed_at, snapshot_id`,
    )
    .all(tenantId, domain);
}

function projectionRows(database, tenantId, domain) {
  return database
    .prepare(
      `SELECT tenant_id, domain, selector_key, snapshot_id, observed_at
       FROM dkim_selector_snapshot_history
       WHERE tenant_id = ? AND domain = ?
       ORDER BY selector_key, observed_at, snapshot_id`,
    )
    .all(tenantId, domain);
}

function snapshotIds(database, tenantId, domain, selectorKey) {
  return projectionRows(database, tenantId, domain)
    .filter((row) => row.selector_key === selectorKey)
    .map((row) => row.snapshot_id);
}

function historyRowCount(database, tenantId, domain) {
  return database
    .prepare(
      `SELECT count(*) AS count FROM dkim_selector_snapshot_history
       WHERE tenant_id = ? AND domain = ?`,
    )
    .get(tenantId, domain).count;
}

function totalChanges(database) {
  return database.prepare("SELECT total_changes() AS count").get().count;
}

function assertProjectionHealthy(database) {
  const drift = database
    .prepare(
      `SELECT drift_kind, count(*) AS count
       FROM dkim_selector_snapshot_history_drift
       GROUP BY drift_kind`,
    )
    .all();
  const counts = new Map(drift.map((row) => [row.drift_kind, row.count]));
  const missing = counts.get("missing") ?? 0;
  const unexpected = counts.get("unexpected") ?? 0;
  if (missing !== 0 || unexpected !== 0) {
    throw new Error(
      `Selector history projection drift: missing=${String(missing)} unexpected=${String(unexpected)}.`,
    );
  }
}
