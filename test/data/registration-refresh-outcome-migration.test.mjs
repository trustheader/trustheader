import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("registration refresh outcome migration 0057", () => {
  it("preserves existing tenant-scoped outcomes and admits only the added permanent outcome", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0056_registration_refresh_outcome.sql", "utf8"));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Synthetic tenant', '2026-08-28T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('tenant-a', 'first.example.invalid', '2026-08-28T00:00:00.000Z', 'central', 'token-a', 1),
          ('tenant-a', 'second.example.invalid', '2026-08-28T00:00:00.000Z', 'central', 'token-b', 1),
          ('tenant-a', 'third.example.invalid', '2026-08-28T00:00:00.000Z', 'central', 'token-c', 1);
        INSERT INTO registration_refresh_outcome (tenant_id, domain, outcome, recorded_at)
        VALUES
          ('tenant-a', 'first.example.invalid', 'unavailable', '2026-08-28T00:00:00.000Z'),
          ('tenant-a', 'second.example.invalid', 'skipped', '2026-08-28T00:00:00.000Z');
      `);

      database.exec(readFileSync("migrations/0057_registration_refresh_outcome_kind.sql", "utf8"));
      database
        .prepare(
          `INSERT INTO registration_refresh_outcome (tenant_id, domain, outcome, recorded_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run("tenant-a", "third.example.invalid", "no-rdap-service", "2026-08-28T00:00:00.000Z");

      expect(
        database
          .prepare(
            `SELECT tenant_id, domain, outcome, recorded_at
             FROM registration_refresh_outcome ORDER BY domain`,
          )
          .all(),
      ).toEqual([
        {
          tenant_id: "tenant-a",
          domain: "first.example.invalid",
          outcome: "unavailable",
          recorded_at: "2026-08-28T00:00:00.000Z",
        },
        {
          tenant_id: "tenant-a",
          domain: "second.example.invalid",
          outcome: "skipped",
          recorded_at: "2026-08-28T00:00:00.000Z",
        },
        {
          tenant_id: "tenant-a",
          domain: "third.example.invalid",
          outcome: "no-rdap-service",
          recorded_at: "2026-08-28T00:00:00.000Z",
        },
      ]);
      expect(() =>
        database
          .prepare(
            `UPDATE registration_refresh_outcome SET outcome = ?
             WHERE tenant_id = ? AND domain = ?`,
          )
          .run("unexpected", "tenant-a", "third.example.invalid"),
      ).toThrow(/CHECK/u);
      expect(
        database
          .prepare("PRAGMA table_info('registration_refresh_outcome')")
          .all()
          .map((column) => column.name),
      ).toEqual(["tenant_id", "domain", "outcome", "recorded_at"]);
      expect(
        database
          .prepare("PRAGMA foreign_key_list('registration_refresh_outcome')")
          .all()
          .map((foreignKey) => [foreignKey.from, foreignKey.table, foreignKey.to]),
      ).toEqual(
        expect.arrayContaining([
          ["tenant_id", "monitored_domain", "tenant_id"],
          ["domain", "monitored_domain", "domain"],
        ]),
      );
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        database
          .prepare("PRAGMA index_list('registration_refresh_outcome')")
          .all()
          .map((index) => index.name),
      ).toContain("registration_refresh_outcome_by_tenant_recorded");
      database
        .prepare("DELETE FROM monitored_domain WHERE tenant_id = ? AND domain = ?")
        .run("tenant-a", "third.example.invalid");
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM registration_refresh_outcome WHERE domain = ?")
          .get("third.example.invalid"),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });
});
