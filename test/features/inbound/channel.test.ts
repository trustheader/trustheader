import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { TenantDatabase } from "../../../src/data/tenant";
import { createD1InboundChannelStore } from "../../../src/features/inbound/channel";

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("inbound receipt observation", () => {
  it("binds tenant-first storage through ordered SQLite parameters", async () => {
    const run = vi.fn(async () => ({ success: true }));
    const bind = vi.fn(() => ({ run }));
    const statements: string[] = [];
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return { bind };
      },
    };
    const store = createD1InboundChannelStore(database as never);

    await store.markReceiptObserved("tenant-a", "2026-08-26T18:28:00.000Z");
    await store.markReceiptObserved("tenant-a", "2026-08-26T18:29:00.000Z");

    const sql = statements[0] ?? "";
    expect(sql).toContain("receipt_observed_at = ?2");
    expect(sql).toContain("updated_at = ?3");
    expect(sql).toContain("WHERE tenant_id = ?1");
    expect(sql).toContain("receipt_verification_state = 'unverified'");
    expect(sql).toContain("receipt_observed_at IS NULL");
    expect(bind).toHaveBeenNthCalledWith(
      1,
      "tenant-a",
      "2026-08-26T18:28:00.000Z",
      "2026-08-26T18:28:00.000Z",
    );
    expect(bind).toHaveBeenNthCalledWith(
      2,
      "tenant-a",
      "2026-08-26T18:29:00.000Z",
      "2026-08-26T18:29:00.000Z",
    );
  });

  it("retains the first observation and confines it to the enabled tenant", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
      sqlite.exec(
        readFileSync(join(repositoryRoot, "migrations/0052_inbound_channel.sql"), "utf8"),
      );
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at) VALUES
          ('tenant-a', 'Tenant A', '2026-08-26T18:00:00.000Z'),
          ('tenant-b', 'Tenant B', '2026-08-26T18:00:00.000Z');
        INSERT INTO inbound_channel (
          tenant_id, opt_in_state, address_token, provider_path,
          receipt_verification_state, enabled_at, receipt_observed_at, updated_at
        ) VALUES
          ('tenant-a', 'enabled', '${"a".repeat(48)}', 'microsoft-365',
           'unverified', '2026-08-26T18:00:00.000Z', NULL, '2026-08-26T18:00:00.000Z'),
          ('tenant-b', 'disabled', '${"b".repeat(48)}', 'google-workspace',
           'unverified', '2026-08-26T18:00:00.000Z', NULL, '2026-08-26T18:00:00.000Z');
      `);
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite));

      await store.markReceiptObserved("tenant-a", "2026-08-26T18:28:00.000Z");
      await store.markReceiptObserved("tenant-a", "2026-08-26T18:29:00.000Z");
      await store.markReceiptObserved("tenant-b", "2026-08-26T18:30:00.000Z");

      expect(
        sqlite
          .prepare(
            `SELECT tenant_id, receipt_verification_state, receipt_observed_at, updated_at
               FROM inbound_channel ORDER BY tenant_id`,
          )
          .all(),
      ).toEqual([
        {
          tenant_id: "tenant-a",
          receipt_verification_state: "receipt-observed",
          receipt_observed_at: "2026-08-26T18:28:00.000Z",
          updated_at: "2026-08-26T18:28:00.000Z",
        },
        {
          tenant_id: "tenant-b",
          receipt_verification_state: "unverified",
          receipt_observed_at: null,
          updated_at: "2026-08-26T18:00:00.000Z",
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("round-trips a complete receiving route only for the mapped tenant domain", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
      sqlite.exec(
        readFileSync(join(repositoryRoot, "migrations/0067_inbound_receiving_route.sql"), "utf8"),
      );
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
          VALUES ('tenant-a', 'Tenant A', '2026-09-04T00:00:00.000Z');
        INSERT INTO monitored_domain (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
          VALUES ('tenant-a', 'tenant.example.invalid', '2026-09-04T00:00:00.000Z', 'central', '${"a".repeat(48)}', 1);
      `);
      const store = createD1InboundChannelStore(sqliteTenantDatabase(sqlite), {
        now: () => new Date("2026-09-04T01:00:00.000Z"),
      });

      await expect(
        store.saveReceivingRoute("tenant-a", {
          receivingDomain: "Tenant.Example.Invalid",
          expectedMailboxDomains: ["MX.Mailbox.Example.Invalid"],
          approvedGatewayDomains: [],
        }),
      ).resolves.toEqual({
        receivingDomain: "tenant.example.invalid",
        expectedMailboxDomains: ["mx.mailbox.example.invalid"],
        approvedGatewayDomains: [],
        updatedAt: "2026-09-04T01:00:00.000Z",
      });
      await expect(store.loadReceivingRoute("tenant-a")).resolves.toEqual({
        receivingDomain: "tenant.example.invalid",
        expectedMailboxDomains: ["mx.mailbox.example.invalid"],
        approvedGatewayDomains: [],
        updatedAt: "2026-09-04T01:00:00.000Z",
      });
      sqlite
        .prepare("UPDATE monitored_domain SET is_active = 0 WHERE tenant_id = ? AND domain = ?")
        .run("tenant-a", "tenant.example.invalid");
      await expect(store.loadReceivingRoute("tenant-a")).resolves.toBeNull();
      await expect(store.loadReceivingRoute("tenant-b")).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });
});

function sqliteTenantDatabase(sqlite: DatabaseSync): TenantDatabase {
  return {
    prepare(sql) {
      let bindings: readonly unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bindings = values;
          return statement;
        },
        first() {
          return Promise.resolve(sqlite.prepare(sql).get(...sqliteBindings(bindings)) ?? null);
        },
        all() {
          return Promise.resolve({ results: sqlite.prepare(sql).all(...sqliteBindings(bindings)) });
        },
        run() {
          return Promise.resolve(sqlite.prepare(sql).run(...sqliteBindings(bindings)));
        },
      };
      return statement;
    },
  };
}

function sqliteBindings(values: readonly unknown[]): (string | number | bigint | null)[] {
  return values.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint"
    ) {
      return value;
    }
    throw new Error("test database received a non-SQL binding");
  });
}
