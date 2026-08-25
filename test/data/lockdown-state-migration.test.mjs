import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");

describe("lockdown state migration 0044", () => {
  it("enforces tenant ownership and closed verification states", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readMigration("0001_initial.sql"));
      database.exec(readMigration("0044_lockdown_state.sql"));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Tenant A', '2026-01-01T00:00:00.000Z');
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES
          ('tenant-a', 'example.invalid', '2026-01-01T00:00:00.000Z', 'central', 'token', 1);
      `);

      database
        .prepare(
          `INSERT INTO lockdown_state
             (tenant_id, policy_domain, status, previous_status, checked_at, state_changed_at,
              observed_message_count, records_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "tenant-a",
          "example.invalid",
          "locked",
          null,
          "2026-08-24T00:00:00.000Z",
          "2026-08-24T00:00:00.000Z",
          0,
          "[]",
        );
      expect(
        database
          .prepare("SELECT status FROM lockdown_state WHERE tenant_id = ? AND policy_domain = ?")
          .get("tenant-a", "example.invalid"),
      ).toEqual({ status: "locked" });
      expect(() =>
        database.prepare("UPDATE lockdown_state SET status = 'assumed-safe'").run(),
      ).toThrow();
      expect(() =>
        database.prepare("UPDATE lockdown_state SET records_json = 'not-json'").run(),
      ).toThrow();
      expect(() =>
        database
          .prepare(
            `INSERT INTO lockdown_state
               (tenant_id, policy_domain, status, checked_at, state_changed_at, records_json)
             VALUES ('tenant-b', 'example.invalid', 'locked', '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z', '[]')`,
          )
          .run(),
      ).toThrow();
    } finally {
      database.close();
    }
  });
});

function readMigration(name) {
  return readFileSync(join(root, "migrations", name), "utf8");
}
