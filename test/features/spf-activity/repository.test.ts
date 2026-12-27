import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { describe, expect, it } from "vitest";

import type { SourceDatabase, SourceQuery } from "../../../src/features/sources/repository";
import { loadSpfSourceObservations } from "../../../src/features/spf-activity/repository";
import { migratedDatabase } from "../../support/migrated-database";

describe("SPF activity repository", () => {
  it("bounds oversized stored message counts without overflow while keeping normal counts intact", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite
        .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
        .run("tenant-a", "Tenant A", "2026-08-01T00:00:00.000Z");

      const insertSource = sqlite.prepare(
        `INSERT INTO source (tenant_id, ip, first_seen, last_seen)
         VALUES ('tenant-a', ?, '2026-08-01T00:00:00.000Z', '2026-08-18T00:00:00.000Z')`,
      );
      insertSource.run("192.0.2.8");
      insertSource.run("198.51.100.9");

      const insertEntity = sqlite.prepare(
        `INSERT INTO source_entity (tenant_id, entity_key, name, attribution, weak)
         VALUES ('tenant-a', ?, ?, 'catalogue', 0)`,
      );
      insertEntity.run("catalogue:primary", "Primary sender");
      insertEntity.run("catalogue:standby", "Standby sender");

      const insertAddress = sqlite.prepare(
        `INSERT INTO source_entity_address (tenant_id, source_ip, entity_key)
         VALUES ('tenant-a', ?, ?)`,
      );
      insertAddress.run("192.0.2.8", "catalogue:primary");
      insertAddress.run("198.51.100.9", "catalogue:standby");

      sqlite
        .prepare(
          `INSERT INTO report (
             id, tenant_id, report_type, reporter_org, reporter_email,
             external_report_id, policy_domain, period_start, period_end,
             r2_key, schema_generation, received_at, record_count
           ) VALUES (1, 'tenant-a', 'dmarc-aggregate', 'Example Receiver',
             'reports@receiver.example.invalid', 'spf-overflow', 'example.invalid',
             1787011200, 1787097600, 'raw/spf-overflow.xml', 'rfc9990',
             '2026-08-19T00:00:00.000Z', 3)`,
        )
        .run();

      const insertRow = sqlite.prepare(
        `INSERT INTO dmarc_row (
           tenant_id, report_id, source_ip, count, disposition,
           dkim_evaluated, spf_evaluated, header_from
         ) VALUES ('tenant-a', 1, ?, ?, 'none', 'pass', 'pass', 'example.invalid')`,
      );
      insertRow.run("192.0.2.8", 9_223_372_036_854_775_807n);
      insertRow.run("192.0.2.8", 9_223_372_036_854_775_807n);
      insertRow.run("198.51.100.9", 14);

      const observations = await loadSpfSourceObservations(sqliteSourceDatabase(sqlite), {
        tenantId: "tenant-a",
        policyDomain: "example.invalid",
        periodStart: 1_787_000_000,
        periodEnd: 1_787_200_000,
      });

      expect(observations).toEqual([
        {
          ip: "192.0.2.8",
          entityKey: "catalogue:primary",
          entityName: "Primary sender",
          messageCount: Number.MAX_SAFE_INTEGER,
        },
        {
          ip: "198.51.100.9",
          entityKey: "catalogue:standby",
          entityName: "Standby sender",
          messageCount: 14,
        },
      ]);
    } finally {
      sqlite.close();
    }
  });
});

function sqliteSourceDatabase(sqlite: DatabaseSync): SourceDatabase {
  return {
    first<T>(query: SourceQuery): Promise<T | null> {
      return Promise.resolve(
        (sqlite.prepare(query.sql).get(...sqliteBindings(query.params)) as T | undefined) ?? null,
      );
    },
    all<T>(query: SourceQuery): Promise<readonly T[]> {
      return Promise.resolve(
        sqlite.prepare(query.sql).all(...sqliteBindings(query.params)) as unknown as readonly T[],
      );
    },
    run(query: SourceQuery): Promise<void> {
      sqlite.prepare(query.sql).run(...sqliteBindings(query.params));
      return Promise.resolve();
    },
  };
}

function sqliteBindings(values: readonly unknown[]): SQLInputValue[] {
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
