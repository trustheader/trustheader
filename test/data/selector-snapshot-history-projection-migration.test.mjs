import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");
const migrationName = "0079_selector_snapshot_history_projection.sql";

describe("selector snapshot history projection migration 0079", () => {
  it("backfills the identical newest twelve result, bounds later growth, and cascades with snapshots", () => {
    const database = databaseBeforeProjection();
    try {
      seedSnapshotHistory(database);
      const before = legacyHistoryRows(database, "tenant-a", "example.invalid");

      database.exec(readMigration(migrationName));

      const projected = projectionHistoryRows(database, "tenant-a", "example.invalid");
      expect(projected).toEqual(before);
      expect(projected.filter((row) => row.selector_key === " MAIL ")).toHaveLength(1);
      expect(projected.filter((row) => row.state === "absent")).toHaveLength(1);
      expect(projected.filter((row) => row.state === "unresolved")).toHaveLength(1);
      expect(historyCount(database, "tenant-a", "example.invalid", "mail")).toBe(12);
      expect(historyCount(database, "tenant-b", "example.invalid", "mail")).toBe(1);

      insertSnapshot(database, "tenant-a", "mail-late-old", "2025-01-01T00:00:00.000Z", "mail", [
        "mail-late-old-a",
        "mail-late-old-b",
      ]);
      expect(historyCount(database, "tenant-a", "example.invalid", "mail")).toBe(12);
      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM dkim_selector_snapshot_history
             WHERE tenant_id = ? AND snapshot_id = ?`,
          )
          .get("tenant-a", "mail-late-old"),
      ).toEqual({ count: 0 });

      insertSnapshot(database, "tenant-a", "mail-25", "2026-09-25T00:00:00.000Z", "mail", [
        "mail-25-a",
        "mail-25-b",
      ]);

      expect(historyCount(database, "tenant-a", "example.invalid", "mail")).toBe(12);
      expect(projectionHistoryRows(database, "tenant-a", "example.invalid")).toEqual(
        legacyHistoryRows(database, "tenant-a", "example.invalid"),
      );
      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM dkim_selector_snapshot_history
             WHERE tenant_id = ? AND domain = ? AND selector_key = ? AND snapshot_id = ?`,
          )
          .get("tenant-a", "example.invalid", "mail", "mail-25"),
      ).toEqual({ count: 1 });

      database
        .prepare("DELETE FROM domain_dns_snapshot WHERE tenant_id = ? AND id = ?")
        .run("tenant-a", "mail-25");
      expect(
        database
          .prepare(
            `SELECT COUNT(*) AS count
             FROM dkim_selector_snapshot_history
             WHERE tenant_id = ? AND snapshot_id = ?`,
          )
          .get("tenant-a", "mail-25"),
      ).toEqual({ count: 0 });
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("discriminates a missing maintenance trigger before accepting the same result", () => {
    const withoutTrigger = databaseBeforeProjection();
    try {
      seedSnapshotHistory(withoutTrigger);
      withoutTrigger.exec(readMigration(migrationName));
      withoutTrigger.exec("DROP TRIGGER dkim_selector_snapshot_history_insert");
      insertSnapshot(withoutTrigger, "tenant-a", "mail-25", "2026-09-25T00:00:00.000Z", "mail", [
        "mail-25-a",
        "mail-25-b",
      ]);

      const legacy = legacyHistoryRows(withoutTrigger, "tenant-a", "example.invalid");
      const projected = projectionHistoryRows(withoutTrigger, "tenant-a", "example.invalid");
      expect(legacy.filter((row) => row.snapshot_id === "mail-25")).toHaveLength(2);
      expect(projected.filter((row) => row.snapshot_id === "mail-25")).toHaveLength(0);
      expect(projected).not.toEqual(legacy);
    } finally {
      withoutTrigger.close();
    }

    const withTrigger = databaseBeforeProjection();
    try {
      seedSnapshotHistory(withTrigger);
      withTrigger.exec(readMigration(migrationName));
      insertSnapshot(withTrigger, "tenant-a", "mail-25", "2026-09-25T00:00:00.000Z", "mail", [
        "mail-25-a",
        "mail-25-b",
      ]);

      expect(projectionHistoryRows(withTrigger, "tenant-a", "example.invalid")).toEqual(
        legacyHistoryRows(withTrigger, "tenant-a", "example.invalid"),
      );
    } finally {
      withTrigger.close();
    }
  });
});

function databaseBeforeProjection() {
  const database = new DatabaseSync(":memory:");
  for (const name of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name < migrationName)
    .sort()) {
    database.exec(readMigration(name));
  }
  return database;
}

function readMigration(name) {
  return readFileSync(join(migrationsDirectory, name), "utf8");
}

function seedSnapshotHistory(database) {
  database.exec(`
    INSERT INTO tenant (tenant_id, name, created_at) VALUES
      ('tenant-a', 'Tenant A', '2026-01-01T00:00:00.000Z'),
      ('tenant-b', 'Tenant B', '2026-01-01T00:00:00.000Z');
    INSERT INTO monitored_domain
      (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
    VALUES
      ('tenant-a', 'example.invalid', '2026-01-01T00:00:00.000Z', 'central', 'token-a', 1),
      ('tenant-b', 'example.invalid', '2026-01-01T00:00:00.000Z', 'central', 'token-b', 1);
  `);
  for (let index = 1; index <= 24; index += 1) {
    insertSnapshot(
      database,
      "tenant-a",
      `mail-${String(index)}`,
      `2026-08-${String(index).padStart(2, "0")}T00:00:00.000Z`,
      index % 2 === 0 ? "MAIL" : "mail",
      [`mail-${String(index)}-a`, `mail-${String(index)}-b`],
    );
  }
  insertSnapshot(database, "tenant-a", "mail-tie-a", "2026-08-24T00:00:00.000Z", "mail", [
    "mail-tie-a",
  ]);
  insertSnapshot(database, "tenant-a", "mail-tie-b", "2026-08-24T00:00:00.000Z", "mail", [
    "mail-tie-b",
  ]);
  insertSnapshot(database, "tenant-b", "mail-1", "2026-08-01T00:00:00.000Z", "mail", ["foreign"]);
  insertSnapshot(database, "tenant-a", "mail-padded", "2026-08-25T00:00:00.000Z", " MAIL ", [
    "mail-padded-a",
  ]);
  insertSnapshot(
    database,
    "tenant-a",
    "secondary-absent",
    "2026-08-26T00:00:00.000Z",
    "secondary",
    [],
    "absent",
  );
  insertSnapshot(
    database,
    "tenant-a",
    "secondary-unresolved",
    "2026-08-27T00:00:00.000Z",
    "secondary",
    [],
    "unresolved",
  );
}

function insertSnapshot(
  database,
  tenantId,
  snapshotId,
  observedAt,
  selector,
  answers,
  state = "present",
) {
  database
    .prepare(
      `INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
       VALUES (?, ?, 'example.invalid', ?, 'scheduled')`,
    )
    .run(tenantId, snapshotId, observedAt);
  const statement = database.prepare(
    `INSERT INTO domain_dns_snapshot_record
       (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
        answer_index, state, value, preference, error_code)
     VALUES (?, ?, 'dkim', ?, 'TXT', ?, ?, ?, ?, NULL, NULL)`,
  );
  const records = answers.length === 0 ? [[0, null]] : answers.entries();
  for (const [answerIndex, value] of records) {
    statement.run(
      tenantId,
      snapshotId,
      `${selector}._domainkey.example.invalid`,
      selector,
      answerIndex,
      state,
      value,
    );
  }
}

function legacyHistoryRows(database, tenantId, domain) {
  return database
    .prepare(
      `WITH ranked_records AS (
         SELECT
           snapshot.tenant_id,
           snapshot.id AS snapshot_id,
           snapshot.observed_at,
           record.selector_key,
           record.state,
           record.answer_index,
           record.value,
           DENSE_RANK() OVER (
             PARTITION BY lower(record.selector_key)
             ORDER BY snapshot.observed_at DESC, snapshot.id DESC
           ) AS history_rank
         FROM domain_dns_snapshot AS snapshot
         CROSS JOIN domain_dns_snapshot_record AS record
         WHERE snapshot.tenant_id = ?
           AND snapshot.domain = ?
           AND record.tenant_id = snapshot.tenant_id
           AND record.snapshot_id = snapshot.id
           AND record.record_kind = 'dkim'
           AND record.record_type = 'TXT'
           AND trim(record.selector_key) <> ''
       )
       SELECT tenant_id, snapshot_id, observed_at, selector_key, state, answer_index, value
       FROM ranked_records
       WHERE history_rank <= 12
       ORDER BY lower(selector_key), observed_at, snapshot_id, answer_index`,
    )
    .all(tenantId, domain);
}

function projectionHistoryRows(database, tenantId, domain) {
  return database
    .prepare(
      `SELECT
         history.tenant_id,
         history.snapshot_id,
         history.observed_at,
         record.selector_key,
         record.state,
         record.answer_index,
         record.value
       FROM dkim_selector_snapshot_history AS history
       CROSS JOIN domain_dns_snapshot_record AS record
       WHERE history.tenant_id = ?
         AND history.domain = ?
         AND record.tenant_id = history.tenant_id
         AND record.snapshot_id = history.snapshot_id
         AND record.record_kind = 'dkim'
         AND record.record_type = 'TXT'
         AND trim(record.selector_key) <> ''
         AND lower(record.selector_key) = history.selector_key
       ORDER BY lower(record.selector_key), history.observed_at, history.snapshot_id, record.answer_index`,
    )
    .all(tenantId, domain);
}

function historyCount(database, tenantId, domain, selectorKey) {
  return database
    .prepare(
      `SELECT COUNT(*) AS count
       FROM dkim_selector_snapshot_history
       WHERE tenant_id = ? AND domain = ? AND selector_key = ?`,
    )
    .get(tenantId, domain, selectorKey).count;
}
