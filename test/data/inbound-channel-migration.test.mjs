import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("inbound channel migration", () => {
  it("keeps an enabled channel tenant-owned and requires an honest receipt state", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0052_inbound_channel.sql", "utf8"));
      database
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Synthetic tenant", "2026-08-26T00:00:00.000Z");

      const insert = database.prepare(`INSERT INTO inbound_channel (
        tenant_id, opt_in_state, address_token, provider_path,
        receipt_verification_state, enabled_at, receipt_observed_at, updated_at
      ) VALUES (?, 'enabled', ?, 'microsoft-365', ?, ?, ?, ?)`);

      expect(() =>
        insert.run(
          "missing-tenant",
          "a".repeat(48),
          "unverified",
          "2026-08-26T00:00:00.000Z",
          null,
          "2026-08-26T00:00:00.000Z",
        ),
      ).toThrow(/FOREIGN KEY/u);
      expect(() =>
        insert.run(
          "tenant-a",
          "b".repeat(48),
          "receipt-observed",
          "2026-08-26T00:00:00.000Z",
          null,
          "2026-08-26T00:00:00.000Z",
        ),
      ).toThrow(/CHECK/u);
      expect(() =>
        insert.run(
          "tenant-a",
          `a${"Z".repeat(47)}`,
          "unverified",
          "2026-08-26T00:00:00.000Z",
          null,
          "2026-08-26T00:00:00.000Z",
        ),
      ).toThrow(/CHECK/u);
    } finally {
      database.close();
    }
  });

  it("contains only channel metadata and never inbound bodies or message identity content", () => {
    const migration = readFileSync("migrations/0052_inbound_channel.sql", "utf8").toLowerCase();
    for (const forbidden of ["body", "subject", "r2_key", "raw_message", "local_part"])
      expect(migration).not.toContain(forbidden);
  });

  it("adds a tenant-scoped receiving route that can reference only an owned monitored domain", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0067_inbound_receiving_route.sql", "utf8"));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES
          ('tenant-a', 'Synthetic tenant A', '2026-09-04T00:00:00.000Z'),
          ('tenant-b', 'Synthetic tenant B', '2026-09-04T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
          VALUES
            ('tenant-a', 'tenant-a.example.invalid', '2026-09-04T00:00:00.000Z', 'central', '${"a".repeat(48)}', 1),
            ('tenant-b', 'inactive.example.invalid', '2026-09-04T00:00:00.000Z', 'central', '${"b".repeat(48)}', 0);
      `);

      const insert = database.prepare(`INSERT INTO inbound_receiving_route (
        tenant_id, receiving_domain, expected_mailbox_domains_json,
        approved_gateway_domains_json, updated_at
      ) VALUES (?, ?, ?, ?, ?)`);
      insert.run(
        "tenant-a",
        "tenant-a.example.invalid",
        '["mx.mailbox.example.invalid"]',
        "[]",
        "2026-09-04T00:00:00.000Z",
      );
      expect(() =>
        insert.run(
          "tenant-b",
          "tenant-a.example.invalid",
          '["mx.mailbox.example.invalid"]',
          "[]",
          "2026-09-04T00:00:00.000Z",
        ),
      ).toThrow(/FOREIGN KEY/u);
      expect(() =>
        insert.run(
          "tenant-b",
          "inactive.example.invalid",
          '["mx.mailbox.example.invalid"]',
          "[]",
          "2026-09-04T00:00:00.000Z",
        ),
      ).toThrow(/active monitored domain/u);

      database
        .prepare("UPDATE monitored_domain SET is_active = 0 WHERE tenant_id = ? AND domain = ?")
        .run("tenant-a", "tenant-a.example.invalid");
      expect(
        database
          .prepare("SELECT COUNT(*) AS count FROM inbound_receiving_route WHERE tenant_id = ?")
          .get("tenant-a")?.count,
      ).toBe(0);
    } finally {
      database.close();
    }
  });
});
