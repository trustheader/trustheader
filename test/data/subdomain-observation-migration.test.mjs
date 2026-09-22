import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");

describe("subdomain observation migration 0043", () => {
  it("enforces tenant ownership and closed provenance values", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readMigration("0001_initial.sql"));
      database.exec(readMigration("0043_subdomain_observation.sql"));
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
          `INSERT INTO subdomain_observation
             (tenant_id, policy_domain, subdomain, provenance, first_observed_at, last_observed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "tenant-a",
          "example.invalid",
          "mail.example.invalid",
          "certificate-transparency",
          "2026-08-01T00:00:00.000Z",
          "2026-08-24T00:00:00.000Z",
        );

      expect(
        database
          .prepare(
            "SELECT subdomain, provenance FROM subdomain_observation WHERE tenant_id = ? AND policy_domain = ?",
          )
          .all("tenant-a", "example.invalid"),
      ).toEqual([
        {
          subdomain: "mail.example.invalid",
          provenance: "certificate-transparency",
        },
      ]);
      expect(() =>
        database
          .prepare(
            `INSERT INTO subdomain_observation
               (tenant_id, policy_domain, subdomain, provenance, first_observed_at, last_observed_at)
             VALUES ('tenant-a', 'example.invalid', 'bad.example.invalid', 'inferred', '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow();
      expect(() =>
        database
          .prepare(
            `INSERT INTO subdomain_observation
               (tenant_id, policy_domain, subdomain, provenance, first_observed_at, last_observed_at)
             VALUES ('tenant-b', 'example.invalid', 'foreign.example.invalid', 'report', '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z')`,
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
