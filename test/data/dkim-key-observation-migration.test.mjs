import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");

describe("DKIM key observation migration 0036", () => {
  it("uses tenant-inclusive keys, snapshot ownership, and append-only rows", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readMigration("0001_initial.sql"));
      database.exec(readMigration("0005_dns_snapshots.sql"));
      database.exec(readMigration("0036_dkim_key_observation.sql"));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES ('tenant-a', 'Tenant A', '2026-01-01T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.invalid', '2026-01-01T00:00:00.000Z', 'central', 'token', 1);
        INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger)
        VALUES ('tenant-a', 'snapshot-a', 'example.invalid', '2026-01-01T00:00:00.000Z', 'scheduled');
      `);

      database
        .prepare(
          `INSERT INTO dkim_key_observation
             (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state, answer_count, key_fingerprint, cname_target)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "tenant-a",
          "snapshot-a",
          "example.invalid",
          "mail-2026",
          "mail-2026._domainkey.example.invalid",
          "2026-01-01T00:00:00.000Z",
          "present",
          1,
          "fingerprint-a",
          null,
        );

      expect(
        database
          .prepare("PRAGMA table_info(dkim_key_observation)")
          .all()
          .filter((column) => column.pk > 0)
          .map((column) => column.name),
      ).toEqual(["tenant_id", "snapshot_id", "selector"]);
      expect(() =>
        database.prepare("UPDATE dkim_key_observation SET key_fingerprint = 'fingerprint-b'").run(),
      ).toThrow(/immutable/u);
      expect(() =>
        database
          .prepare(
            `INSERT INTO dkim_key_observation
               (tenant_id, snapshot_id, domain, selector, lookup_name, observed_at, state, answer_count)
             VALUES ('tenant-b', 'snapshot-a', 'example.invalid', 'mail-2026', 'mail-2026._domainkey.example.invalid', '2026-01-01T00:00:00.000Z', 'absent', 0)`,
          )
          .run(),
      ).toThrow();
      database
        .prepare("DELETE FROM domain_dns_snapshot WHERE tenant_id = ? AND id = ?")
        .run("tenant-a", "snapshot-a");
      expect(database.prepare("SELECT COUNT(*) AS count FROM dkim_key_observation").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  });
});

function readMigration(name) {
  return readFileSync(join(root, "migrations", name), "utf8");
}
