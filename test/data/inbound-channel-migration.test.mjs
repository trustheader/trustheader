import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

describe("inbound channel migration", () => {
  it("retires singleton storage without guessing a route attribution", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
      database.exec(readFileSync("migrations/0041_inbound_evidence.sql", "utf8"));
      database.exec(readFileSync("migrations/0046_inbound_signal.sql", "utf8"));
      database.exec(readFileSync("migrations/0052_inbound_channel.sql", "utf8"));
      database.exec(readFileSync("migrations/0064_inbound_sender_evidence.sql", "utf8"));
      database.exec(readFileSync("migrations/0067_inbound_receiving_route.sql", "utf8"));
      database.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES
          ('tenant-a', 'Synthetic tenant A', '2026-09-09T00:00:00.000Z'),
          ('tenant-b', 'Synthetic tenant B', '2026-09-09T00:00:00.000Z');
        INSERT INTO inbound_channel (
          tenant_id, opt_in_state, address_token, provider_path,
          receipt_verification_state, enabled_at, receipt_observed_at, updated_at
        ) VALUES
          ('tenant-a', 'enabled', '${"a".repeat(48)}', 'microsoft-365',
           'unverified', '2026-09-09T00:00:00.000Z', NULL, '2026-09-09T00:00:00.000Z'),
          ('tenant-b', 'enabled', '${"b".repeat(48)}', 'microsoft-365',
           'unverified', '2026-09-09T00:00:00.000Z', NULL, '2026-09-09T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
          VALUES ('tenant-a', 'route.example.invalid', '2026-09-09T00:00:00.000Z', 'central', '${"c".repeat(48)}', 1);
        INSERT INTO inbound_receiving_route (
          tenant_id, receiving_domain, expected_mailbox_domains_json,
          approved_gateway_domains_json, updated_at
        ) VALUES ('tenant-a', 'route.example.invalid', '["mx.example.invalid"]', '[]', '2026-09-09T00:00:00.000Z');
        INSERT INTO correspondent (tenant_id, sender_domain, first_seen_at, last_seen_at, observed_count)
          VALUES ('tenant-a', 'sender.example.invalid', '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z', 1);
        INSERT INTO inbound_evidence (
          tenant_id, evidence_id, correspondent_sender_domain, received_at, classification,
          dimensions_json, verdicts_json, verdict_provenance
        ) VALUES ('tenant-a', 'historic', 'sender.example.invalid', '2026-09-09T00:00:00.000Z',
          'dual-delivery', '{}', '[]', 'unverified-channel');
      `);

      database.exec(readFileSync("migrations/0080_inbound_receiving_channel_v2.sql", "utf8"));
      database.exec(
        readFileSync("migrations/0083_remove_inbound_receiving_compatibility.sql", "utf8"),
      );

      expect(
        database
          .prepare(
            "SELECT tenant_id, channel_id, address_token, provider_path FROM inbound_channel_v2 ORDER BY tenant_id",
          )
          .all(),
      ).toEqual([
        expect.objectContaining({
          tenant_id: "tenant-a",
          address_token: "a".repeat(48),
          provider_path: "microsoft-365",
        }),
        expect.objectContaining({
          tenant_id: "tenant-b",
          address_token: "b".repeat(48),
          provider_path: "microsoft-365",
        }),
      ]);
      expect(
        database
          .prepare("SELECT channel_id FROM inbound_channel_v2")
          .all()
          .every(({ channel_id }) => /^[0-9a-f]{32}$/.test(channel_id)),
      ).toBe(true);
      expect(
        database
          .prepare(
            `SELECT name FROM sqlite_schema
              WHERE (type = 'table' AND name IN ('inbound_channel', 'inbound_receiving_route'))
                 OR (type = 'trigger' AND name = 'inbound_receiving_route_revoked_on_domain_deactivation')
              ORDER BY name`,
          )
          .all(),
      ).toEqual([]);
      expect(
        database.prepare("SELECT COUNT(*) AS count FROM inbound_receiving_route_v2").get()?.count,
      ).toBe(0);
      expect(
        database
          .prepare(
            "SELECT receiving_channel_id FROM inbound_evidence WHERE evidence_id = 'historic'",
          )
          .get(),
      ).toEqual({ receiving_channel_id: null });
      const tenantBChannel = database
        .prepare("SELECT channel_id FROM inbound_channel_v2 WHERE tenant_id = 'tenant-b'")
        .get()?.channel_id;
      expect(() =>
        database
          .prepare(`UPDATE inbound_evidence
                       SET receiving_channel_id = ?
                     WHERE tenant_id = 'tenant-a' AND evidence_id = 'historic'`)
          .run(tenantBChannel),
      ).toThrow(/must belong to tenant/u);
      expect(() =>
        database
          .prepare(`INSERT INTO inbound_assessability (
                      tenant_id, status, assessed_at, reason, receiving_channel_id
                    ) VALUES ('tenant-a', 'unavailable', '2026-09-09T00:00:00.000Z', NULL, ?)`)
          .run(tenantBChannel),
      ).toThrow(/must belong to tenant/u);
    } finally {
      database.close();
    }
  });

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
