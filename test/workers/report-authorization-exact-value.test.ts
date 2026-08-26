import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import type { ExactValueDnsPublisher } from "../../src/dns/exact-value-publisher";
import {
  applyExactValue,
  type ExactValueDnsOperation,
} from "../../src/workers/report-authorization-dns";

const tenantId = "tenant-a";
const reportingDomain = "reports.example.invalid";
const operation = {
  operationId: "01K3C000000000000000000001",
  tenantId,
  name: `_record.${reportingDomain}`,
  type: "TXT",
  expectedCurrent: ["old"],
  proposed: ["new"],
} satisfies ExactValueDnsOperation;

describe("report-authorization exact-value state machine", () => {
  it("resumes a crash after provider publication, avoids I/O after verification, and denies conflicting reuse", async () => {
    const sqlite = schema();
    const database = d1(sqlite, { failPublishedOnce: true });
    let current = ["old"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const readBack = vi.fn(async () => ({ status: "verified" as const, values: current }));
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack,
    };
    const env = environment(database);

    await expect(applyExactValue(env as never, { tenantId }, operation, runtime)).resolves.toEqual({
      status: "unavailable",
    });
    expect(state(sqlite)).toMatchObject({ state: "reserved", attempts: 1 });

    await expect(applyExactValue(env as never, { tenantId }, operation, runtime)).resolves.toEqual({
      status: "verified",
    });
    expect(state(sqlite)).toMatchObject({ state: "read-back-ok", attempts: 2 });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readBack).toHaveBeenCalledTimes(1);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({ count: 1 });

    await expect(applyExactValue(env as never, { tenantId }, operation, runtime)).resolves.toEqual({
      status: "already-verified",
    });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readBack).toHaveBeenCalledTimes(1);

    await expect(
      applyExactValue(
        env as never,
        { tenantId },
        { ...operation, proposed: ["different"] },
        runtime,
      ),
    ).resolves.toEqual({ status: "conflict" });
    expect(replace).toHaveBeenCalledTimes(2);
    expect(readBack).toHaveBeenCalledTimes(1);
    sqlite.close();
  });

  it("denies an outside-zone name before provider or resolver I/O", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const readBack = vi.fn(() => {
      throw new Error("resolver must remain unreachable");
    });

    await expect(
      applyExactValue(
        environment(database) as never,
        { tenantId },
        { ...operation, operationId: "01K3C000000000000000000002", name: "outside.invalid" },
        { createPublisher, readBack },
      ),
    ).resolves.toEqual({ status: "denied" });
    expect(createPublisher).not.toHaveBeenCalled();
    expect(readBack).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT reason FROM dns_operation_denial").get()).toMatchObject({
      reason: "tenant-or-zone-denied",
    });
    sqlite.close();
  });
});

function schema(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync("migrations/0001_initial.sql", "utf8"));
  sqlite.exec(readFileSync("migrations/0048_dns_operation_reservation.sql", "utf8"));
  sqlite
    .prepare("INSERT INTO tenant (tenant_id, name, created_at) VALUES (?, ?, ?)")
    .run(tenantId, "Synthetic tenant", "2026-08-26T00:00:00.000Z");
  return sqlite;
}

function environment(database: D1Database) {
  return {
    DB: database,
    REPORTING_DOMAIN: reportingDomain,
    REPORT_AUTH_DNS_TOKEN: "test-token",
    REPORT_AUTH_ZONE_ID: "test-zone",
    DNS_RESOLVER_PRIMARY: "https://resolver-one.example.invalid/dns-query",
    DNS_RESOLVER_SECONDARY: "https://resolver-two.example.invalid/dns-query",
  };
}

function state(sqlite: DatabaseSync) {
  return sqlite.prepare("SELECT state, attempts FROM dns_operation").get();
}

function same(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    [...left].sort().every((value, index) => value === [...right].sort()[index])
  );
}

function d1(sqlite: DatabaseSync, options: { failPublishedOnce?: boolean } = {}): D1Database {
  let failPublishedOnce = options.failPublishedOnce === true;
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let bindings: SQLInputValue[] = [];
      const wrapped = {
        bind(...values: SQLInputValue[]) {
          bindings = values;
          return wrapped;
        },
        first() {
          return Promise.resolve(statement.get(...bindings) ?? null);
        },
        all() {
          return Promise.resolve({ results: statement.all(...bindings), success: true });
        },
        run() {
          if (failPublishedOnce && sql.includes("SET state = 'published'")) {
            failPublishedOnce = false;
            return Promise.reject(new Error("synthetic crash after provider publication"));
          }
          const result = statement.run(...bindings);
          return Promise.resolve({
            success: true,
            meta: { changes: Number(result.changes) },
            results: [],
          });
        },
      };
      return wrapped;
    },
    async batch(statements: D1PreparedStatement[]) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  } as unknown as D1Database;
}
