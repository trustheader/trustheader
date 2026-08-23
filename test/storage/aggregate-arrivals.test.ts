import { expect, it } from "vitest";
import {
  type AggregateArrivalDatabase,
  type AggregateArrivalSqlCommand,
  recordDmarcAggregateArrival,
} from "../../src/storage/aggregate-arrivals";

it("upserts one identity per raw key and normalized parsed domain, preserving first timestamps", async () => {
  const fake = fakeDatabase(["example.invalid", "second.example.invalid"]);

  await expect(
    recordDmarcAggregateArrival(
      fake.database,
      arrivalInput({
        policyDomain: "Example.Invalid.",
        receivedAt: "2026-08-23T01:00:00.000Z",
        parsedAt: "2026-08-23T01:01:00.000Z",
        storageAdmission: "stored",
      }),
    ),
  ).resolves.toBe("recorded");
  await expect(
    recordDmarcAggregateArrival(
      fake.database,
      arrivalInput({
        policyDomain: "example.invalid",
        receivedAt: "2026-08-23T02:00:00.000Z",
        parsedAt: "2026-08-23T02:01:00.000Z",
        storageAdmission: "duplicate",
      }),
    ),
  ).resolves.toBe("recorded");
  await recordDmarcAggregateArrival(
    fake.database,
    arrivalInput({ policyDomain: "second.example.invalid", storageAdmission: "duplicate" }),
  );
  await recordDmarcAggregateArrival(
    fake.database,
    arrivalInput({ r2Key: "raw/second.xml", storageAdmission: "duplicate" }),
  );

  expect([...fake.rows.values()]).toEqual([
    {
      tenantId: "tenant-a",
      r2Key: "raw/one.xml",
      policyDomain: "example.invalid",
      receivedAt: "2026-08-23T01:00:00.000Z",
      parsedAt: "2026-08-23T01:01:00.000Z",
    },
    {
      tenantId: "tenant-a",
      r2Key: "raw/one.xml",
      policyDomain: "second.example.invalid",
      receivedAt: "2026-08-23T00:00:00.000Z",
      parsedAt: "2026-08-23T00:01:00.000Z",
    },
    {
      tenantId: "tenant-a",
      r2Key: "raw/second.xml",
      policyDomain: "example.invalid",
      receivedAt: "2026-08-23T00:00:00.000Z",
      parsedAt: "2026-08-23T00:01:00.000Z",
    },
  ]);
  expect(fake.rows).toHaveLength(3);
});

it("does not admit a parsed domain unless it is actively monitored for the tenant", async () => {
  const fake = fakeDatabase([]);

  await expect(recordDmarcAggregateArrival(fake.database, arrivalInput())).resolves.toBe("ignored");

  expect(fake.rows).toHaveLength(0);
  expect(fake.commands[0]?.sql).toContain("is_active = 1");
  expect(fake.commands[0]?.params).toEqual([
    "tenant-a",
    "raw/one.xml",
    "example.invalid",
    "2026-08-23T00:00:00.000Z",
    "2026-08-23T00:01:00.000Z",
    "tenant-a",
    "example.invalid",
  ]);
});

it("excludes operator uploads and backfills before any D1 query", async () => {
  const fake = fakeDatabase(["example.invalid"]);

  await expect(
    recordDmarcAggregateArrival(
      fake.database,
      arrivalInput({ ingestOrigin: "operator-upload", storageAdmission: "stored" }),
    ),
  ).resolves.toBe("ignored");

  expect(fake.commands).toHaveLength(0);
  expect(fake.rows).toHaveLength(0);
});

it("keeps the arrival seam independent of report authenticity predicates", async () => {
  const fake = fakeDatabase(["example.invalid"]);

  await recordDmarcAggregateArrival(fake.database, arrivalInput({ storageAdmission: "duplicate" }));

  expect(fake.commands).toHaveLength(1);
  expect(fake.commands.every(({ sql }) => !/authenticity/i.test(sql))).toBe(true);
});

interface ArrivalRow {
  readonly tenantId: string;
  readonly r2Key: string;
  readonly policyDomain: string;
  readonly receivedAt: string;
  readonly parsedAt: string;
}

function fakeDatabase(activeDomains: readonly string[]): {
  readonly database: AggregateArrivalDatabase;
  readonly commands: AggregateArrivalSqlCommand[];
  readonly rows: Map<string, ArrivalRow>;
} {
  const rows = new Map<string, ArrivalRow>();
  const commands: AggregateArrivalSqlCommand[] = [];
  const active = new Set(activeDomains);
  const first = async <T>(command: AggregateArrivalSqlCommand): Promise<T | null> => {
    commands.push(command);
    const [tenantId, r2Key, policyDomain, receivedAt, parsedAt, guardTenantId, guardDomain] =
      command.params;
    if (
      typeof tenantId !== "string" ||
      typeof r2Key !== "string" ||
      typeof policyDomain !== "string" ||
      typeof receivedAt !== "string" ||
      typeof parsedAt !== "string" ||
      guardTenantId !== tenantId ||
      guardDomain !== policyDomain ||
      !active.has(policyDomain)
    ) {
      return null;
    }
    const key = `${tenantId}\u0000${r2Key}\u0000${policyDomain}`;
    const current = rows.get(key);
    if (current === undefined) {
      rows.set(key, { tenantId, r2Key, policyDomain, receivedAt, parsedAt });
    }
    const stored = rows.get(key);
    if (stored === undefined) throw new Error("fake arrival upsert lost its row");
    return {
      tenant_id: stored.tenantId,
      r2_key: stored.r2Key,
      policy_domain: stored.policyDomain,
      received_at: stored.receivedAt,
      parsed_at: stored.parsedAt,
    } as T;
  };
  return { database: { first }, commands, rows };
}

function arrivalInput(
  overrides: Partial<{
    tenantId: string;
    r2Key: string;
    policyDomain: string;
    receivedAt: string;
    parsedAt: string;
    ingestOrigin: "smtp" | "operator-upload";
    storageAdmission: "stored" | "duplicate";
  }> = {},
) {
  return {
    tenantId: "tenant-a",
    r2Key: "raw/one.xml",
    policyDomain: "example.invalid",
    receivedAt: "2026-08-23T00:00:00.000Z",
    parsedAt: "2026-08-23T00:01:00.000Z",
    ingestOrigin: "smtp" as const,
    storageAdmission: "stored" as const,
    ...overrides,
  };
}
