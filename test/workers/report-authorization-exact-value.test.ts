import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import type { ExactValueDnsPublisher } from "../../src/dns/exact-value-publisher";
import {
  applyExactValue,
  type ExactValueDnsOperation,
  proofScratchWrite,
  proofTeardown,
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

    await expect(
      applyExactValue(
        env as never,
        { tenantId },
        { ...operation, operationId: `proof:${operation.operationId}` },
        runtime,
      ),
    ).resolves.toEqual({ status: "denied" });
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

  it("writes only an allowlisted in-zone scratch record through a proof-marked reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        runtime,
      ),
    ).resolves.toEqual({ status: "verified" });
    expect(current).toEqual(["scratch"]);
    expect(sqlite.prepare("SELECT operation_id FROM dns_operation").get()).toMatchObject({
      operation_id: expect.stringMatching(/^proof:[0-9A-HJKMNP-TV-Z]{26}$/u),
    });
    expect(sqlite.prepare("SELECT operation_id FROM dns_operation_ledger").get()).toMatchObject({
      operation_id: expect.stringMatching(/^proof:[0-9A-HJKMNP-TV-Z]{26}$/u),
    });
    sqlite.close();
  });

  it("rejects empty, outside-zone, and non-allowlisted proof targets before provider I/O", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const env = environment(database);

    for (const input of [
      { name: operation.name, type: "TXT" as const, value: "scratch" },
      { name: "outside.invalid", type: "TXT" as const, value: "scratch" },
    ]) {
      await expect(
        proofScratchWrite(env as never, { tenantId }, input, { createPublisher }),
      ).resolves.toEqual({
        status: "denied",
      });
    }
    expect(createPublisher).not.toHaveBeenCalled();
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_denial").get(),
    ).toMatchObject({
      count: 2,
    });

    await expect(
      proofScratchWrite(
        { ...env, DNS_PROOF_ALLOWLIST: "other.example.invalid" } as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "denied" });
    await expect(
      proofTeardown(
        { ...env, DNS_PROOF_ALLOWLIST: "other.example.invalid" } as never,
        { tenantId },
        { name: operation.name, type: "TXT" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "denied" });
    expect(createPublisher).not.toHaveBeenCalled();
    sqlite.close();
  });

  it("tears down an allowlisted record through a separate proof-marked reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["scratch"];
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read: async () => current, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(
      proofTeardown(env as never, { tenantId }, { name: operation.name, type: "TXT" }, runtime),
    ).resolves.toEqual({
      status: "verified",
    });
    expect(current).toEqual([]);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({
      count: 1,
    });
    sqlite.close();
  });

  it("refuses a teardown proposal while a different proof proposal remains active", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    const createPublisher = vi.fn(() => ({
      read: vi.fn(async () => current),
      replace: vi.fn(async (_name, _type, _expected, proposed) => {
        current = [...proposed];
        return "applied" as const;
      }),
    }));
    const runtime = {
      createPublisher,
      readBack: vi.fn(async () => ({ status: "unavailable" as const })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        runtime,
      ),
    ).resolves.toEqual({ status: "unavailable" });
    await expect(
      proofTeardown(env as never, { tenantId }, { name: operation.name, type: "TXT" }, runtime),
    ).resolves.toEqual({ status: "unavailable" });
    // The scratch write constructs one publisher for its current-value preflight
    // and one for the reserved mutation. Teardown must not construct another.
    expect(createPublisher).toHaveBeenCalledTimes(2);
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({ count: 1 });
    sqlite.close();
  });

  it("fails proof preflight without resolver configuration before provider read or reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const {
      DNS_RESOLVER_PRIMARY: _primary,
      DNS_RESOLVER_SECONDARY: _secondary,
      ...env
    } = {
      ...environment(database),
      DNS_PROOF_ALLOWLIST: operation.name,
    };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "unavailable" });
    expect(createPublisher).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation").get()).toMatchObject({
      count: 0,
    });
    sqlite.close();
  });

  it("fails an invalid resolver endpoint before provider read or reservation", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const createPublisher = vi.fn(() => {
      throw new Error("provider must remain unreachable");
    });
    const env = {
      ...environment(database),
      DNS_PROOF_ALLOWLIST: operation.name,
      DNS_RESOLVER_PRIMARY: "not-a-valid-url",
    };

    await expect(
      proofScratchWrite(
        env as never,
        { tenantId },
        { name: operation.name, type: "TXT", value: "scratch" },
        { createPublisher },
      ),
    ).resolves.toEqual({ status: "unavailable" });
    expect(createPublisher).not.toHaveBeenCalled();
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation").get()).toMatchObject({
      count: 0,
    });
    sqlite.close();
  });

  it("audits malformed proof RPC input without throwing", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };

    await expect(proofScratchWrite(env as never, { tenantId }, null)).resolves.toEqual({
      status: "denied",
    });
    await expect(proofTeardown(env as never, { tenantId }, null)).resolves.toEqual({
      status: "denied",
    });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_denial").get(),
    ).toMatchObject({ count: 2 });
    sqlite.close();
  });

  it("recovers the existing reserved proof operation instead of creating a second proof marker", async () => {
    const sqlite = schema();
    const database = d1(sqlite, { failPublishedOnce: true });
    let current = ["old"];
    const read = vi.fn(async () => current);
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read, replace })),
      readBack: vi.fn(async () => ({ status: "verified" as const, values: current })),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };
    const input = { name: operation.name, type: "TXT", value: "scratch" } as const;

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "unavailable",
    });
    expect(state(sqlite)).toMatchObject({ state: "reserved", attempts: 1 });

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "verified",
    });
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({
      count: 1,
    });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({
      count: 1,
    });
    expect(read).toHaveBeenCalledTimes(1);
    sqlite.close();
  });

  it("resumes an existing published proof operation through read-back with one ledger row", async () => {
    const sqlite = schema();
    const database = d1(sqlite);
    let current = ["old"];
    let readBackAttempt = 0;
    const read = vi.fn(async () => current);
    const replace = vi.fn<ExactValueDnsPublisher["replace"]>(
      async (_name, _type, expected, proposed) => {
        if (same(current, proposed)) return "already-applied";
        if (!same(current, expected)) return "stale-current";
        current = [...proposed];
        return "applied";
      },
    );
    const runtime = {
      createPublisher: vi.fn(() => ({ read, replace })),
      readBack: vi.fn(async () => {
        readBackAttempt += 1;
        return readBackAttempt === 1
          ? { status: "unavailable" as const }
          : { status: "verified" as const, values: current };
      }),
    };
    const env = { ...environment(database), DNS_PROOF_ALLOWLIST: operation.name };
    const input = { name: operation.name, type: "TXT", value: "scratch" } as const;

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "unavailable",
    });
    expect(state(sqlite)).toMatchObject({ state: "published", attempts: 1 });

    await expect(proofScratchWrite(env as never, { tenantId }, input, runtime)).resolves.toEqual({
      status: "verified",
    });
    expect(
      sqlite
        .prepare("SELECT COUNT(*) AS count FROM dns_operation WHERE operation_id LIKE 'proof:%'")
        .get(),
    ).toMatchObject({
      count: 1,
    });
    expect(
      sqlite.prepare("SELECT COUNT(*) AS count FROM dns_operation_ledger").get(),
    ).toMatchObject({
      count: 1,
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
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
