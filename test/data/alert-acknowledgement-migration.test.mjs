import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

const migrationsDirectory = join(import.meta.dirname, "..", "..", "migrations");

describe("alert acknowledgement migration 0068", () => {
  it("keeps one tenant-bound immutable acknowledgement per alert", () => {
    const database = databaseThrough("0068_alert_event_acknowledgement.sql");
    database.exec(`
      INSERT INTO tenant (tenant_id, name, created_at) VALUES
        ('tenant-a', 'Tenant A', '2026-09-03T00:00:00.000Z'),
        ('tenant-b', 'Tenant B', '2026-09-03T00:00:00.000Z');
      INSERT INTO alert_rule
        (id, tenant_id, rule_type, config_json, is_enabled, created_at, updated_at)
      VALUES
        (1001, 'tenant-a', 'test-a', '{}', 1, '2026-09-03T00:00:00.000Z', '2026-09-03T00:00:00.000Z'),
        (1002, 'tenant-b', 'test-b', '{}', 1, '2026-09-03T00:00:00.000Z', '2026-09-03T00:00:00.000Z');
      INSERT INTO alert_event
        (id, tenant_id, alert_rule_id, domain, event_type, severity, created_at)
      VALUES
        (2001, 'tenant-a', 1001, 'a.example.invalid', 'test', 'warn', '2026-09-03T00:00:00.000Z'),
        (2002, 'tenant-b', 1002, 'b.example.invalid', 'test', 'warn', '2026-09-03T00:00:00.000Z');
      INSERT INTO alert_event_acknowledgement
        (tenant_id, alert_event_id, acknowledged_at, acknowledged_by)
      VALUES ('tenant-a', 2001, '2026-09-03T01:00:00.000Z', 'operator@example.invalid');
    `);

    expect(() =>
      database.exec(`INSERT INTO alert_event_acknowledgement
        (tenant_id, alert_event_id, acknowledged_at, acknowledged_by)
        VALUES ('tenant-a', 2001, '2026-09-03T02:00:00.000Z', 'other@example.invalid')`),
    ).toThrow();
    expect(() =>
      database.exec(`INSERT INTO alert_event_acknowledgement
        (tenant_id, alert_event_id, acknowledged_at, acknowledged_by)
        VALUES ('tenant-a', 2002, '2026-09-03T02:00:00.000Z', 'operator@example.invalid')`),
    ).toThrow();
    expect(() =>
      database.exec(`UPDATE alert_event_acknowledgement
        SET acknowledged_at = '2026-09-03T02:00:00.000Z',
            acknowledged_by = 'other@example.invalid'
        WHERE tenant_id = 'tenant-a' AND alert_event_id = 2001`),
    ).toThrow(/immutable/);
    expect(database.prepare(`SELECT * FROM alert_event_acknowledgement`).all()).toEqual([
      {
        tenant_id: "tenant-a",
        alert_event_id: 2001,
        acknowledged_at: "2026-09-03T01:00:00.000Z",
        acknowledged_by: "operator@example.invalid",
      },
    ]);
    database.close();
  });
});

function databaseThrough(lastMigration) {
  const database = new DatabaseSync(":memory:");
  for (const migration of readdirSync(migrationsDirectory)
    .filter((name) => name.endsWith(".sql") && name <= lastMigration)
    .sort()) {
    database.exec(readFileSync(join(migrationsDirectory, migration), "utf8"));
  }
  return database;
}
