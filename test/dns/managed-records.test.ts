import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { TenantDatabase } from "../../src/data/tenant";
import {
  createD1ManagedRecordRepository,
  createManagedRecordService,
  type ManagedRecordComparison,
  type ManagedRecordRepository,
} from "../../src/dns/managed-records";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

const comparison: ManagedRecordComparison = {
  tenantId: "tenant-a",
  domain: "example.invalid",
  previousObservedAt: "2026-08-23T00:00:00.000Z",
  currentObservedAt: "2026-08-24T00:00:00.000Z",
  records: [
    {
      recordKind: "external-authorization",
      recordName: "example.invalid._report._dmarc.reports.example.invalid",
      recordType: "TXT",
      previousState: "present",
      previousValues: ["v=DMARC1;"],
      currentState: "present",
      currentValues: ["v=DMARC1; p=reject"],
    },
    {
      recordKind: "spf",
      recordName: "example.invalid",
      recordType: "TXT",
      previousState: "present",
      previousValues: ["v=spf1 -all"],
      currentState: "present",
      currentValues: ["v=spf1 ~all"],
    },
  ],
};

describe("managed DNS record restoration", () => {
  it("reserves a tenant-scoped DNS operation through real SQLite bindings", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(readFileSync(join(repositoryRoot, "migrations/0001_initial.sql"), "utf8"));
      sqlite.exec(
        readFileSync(join(repositoryRoot, "migrations/0048_dns_operation_reservation.sql"), "utf8"),
      );
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Tenant A', '2026-08-24T00:00:00.000Z');
      `);
      const repository = createD1ManagedRecordRepository(
        sqliteTenantDatabase(sqlite) as unknown as D1Database,
      );

      await expect(
        repository.reserveOperation({
          tenantId: "tenant-a",
          operationId: "01K3C000000000000000000010",
          name: "fixture._report._dmarc.example.invalid",
          type: "TXT",
          expectedCurrent: ["v=DMARC1; p=none;"],
          proposed: ["v=DMARC1;"],
        }),
      ).resolves.toMatchObject({ status: "reserved", firstAttemptAt: expect.any(String) });
      expect(
        sqlite.prepare("SELECT tenant_id, operation_id, state, attempts FROM dns_operation").get(),
      ).toEqual({
        tenant_id: "tenant-a",
        operation_id: "01K3C000000000000000000010",
        state: "reserved",
        attempts: 1,
      });
      const retry = {
        tenantId: "tenant-a",
        operationId: "01K3C000000000000000000011",
        name: "fixture._report._dmarc.example.invalid",
        type: "TXT" as const,
        expectedCurrent: ["v=DMARC1; p=none;"],
        proposed: ["v=DMARC1;"],
      };
      await expect(repository.reserveOperation(retry)).resolves.toMatchObject({
        status: "conflict",
      });
      sqlite.exec(
        "UPDATE dns_operation SET first_attempt_at='2020-01-01T00:00:00.000Z', state='published'",
      );
      await expect(repository.reserveOperation(retry)).resolves.toMatchObject({
        status: "reserved",
      });
    } finally {
      sqlite.close();
    }
  });

  it("does not report an unchanged TXT set whose answer order rotated as drift", async () => {
    const sqlite = new DatabaseSync(":memory:");
    try {
      for (const name of readdirSync(join(repositoryRoot, "migrations"))
        .filter((file) => file.endsWith(".sql"))
        .sort()) {
        sqlite.exec(readFileSync(join(repositoryRoot, "migrations", name), "utf8"));
      }
      sqlite.exec(`
        INSERT INTO tenant (tenant_id, name, created_at)
        VALUES ('tenant-a', 'Tenant A', '2026-08-24T00:00:00.000Z')
        ON CONFLICT (tenant_id) DO NOTHING;
        INSERT INTO monitored_domain
          (tenant_id, domain, added_at, ingest_mode, report_token, is_active)
        VALUES ('tenant-a', 'example.invalid', '2026-08-01T00:00:00.000Z', 'central', 'token', 1);
        INSERT INTO domain_dns_snapshot (tenant_id, id, domain, observed_at, trigger) VALUES
          ('tenant-a', 'snap-1', 'example.invalid', '2026-08-23T00:00:00.000Z', 'scheduled'),
          ('tenant-a', 'snap-2', 'example.invalid', '2026-08-24T00:00:00.000Z', 'scheduled');
        INSERT INTO domain_dns_snapshot_record
          (tenant_id, snapshot_id, record_kind, lookup_name, record_type, selector_key,
           answer_index, state, value)
        VALUES
          ('tenant-a', 'snap-1', 'spf', 'example.invalid', 'TXT', '', 0, 'present', 'verification=a'),
          ('tenant-a', 'snap-1', 'spf', 'example.invalid', 'TXT', '', 1, 'present', 'v=spf1 -all'),
          ('tenant-a', 'snap-2', 'spf', 'example.invalid', 'TXT', '', 0, 'present', 'v=spf1 -all'),
          ('tenant-a', 'snap-2', 'spf', 'example.invalid', 'TXT', '', 1, 'present', 'verification=a');
      `);
      const repository = createD1ManagedRecordRepository(
        sqliteTenantDatabase(sqlite) as unknown as D1Database,
      );

      const loaded = await repository.loadComparison("tenant-a", "example.invalid");

      expect(loaded?.records).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("restores the exact last-known-good value and appends actor/from/to history", async () => {
    const repository = memoryRepository();
    const apply = vi.fn(() =>
      Promise.resolve({ status: "verified" as const, observedValues: ["v=DMARC1;"] }),
    );
    const service = createManagedRecordService(repository, [
      { tenantId: "tenant-a", recordKind: "external-authorization", apply },
    ]);
    const records = await service.list("tenant-a", "example.invalid");
    const managed = records.find((record) => record.management === "managed");
    if (managed === undefined) throw new Error("managed record missing");

    await expect(
      service.restore({
        tenantId: "tenant-a",
        domain: "example.invalid",
        recordKey: managed.recordKey,
        expectedCurrentValues: ["v=DMARC1; p=reject"],
        actor: "operator@example.invalid",
        at: "2026-08-24T01:00:00.000Z",
        operationId: "01K3C000000000000000000001",
      }),
    ).resolves.toMatchObject({ status: "restored", restoredValue: "v=DMARC1;" });

    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "01K3C000000000000000000001",
        expectedCurrentValues: ["v=DMARC1; p=reject"],
        proposedValues: ["v=DMARC1;"],
      }),
    );
    expect(repository.appendRestore).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: "operator@example.invalid",
        previousValue: "v=DMARC1; p=reject",
        newValue: "v=DMARC1;",
      }),
    );
  });

  it("rejects stale confirmation and never publishes unmanaged records", async () => {
    const repository = memoryRepository();
    const apply = vi.fn(() =>
      Promise.resolve({ status: "verified" as const, observedValues: ["v=DMARC1;"] }),
    );
    const service = createManagedRecordService(repository, [
      { tenantId: "tenant-a", recordKind: "external-authorization", apply },
    ]);
    const records = await service.list("tenant-a", "example.invalid");
    const managed = records.find((record) => record.management === "managed");
    const unmanaged = records.find((record) => record.management === "unmanaged");
    if (managed === undefined || unmanaged === undefined) throw new Error("drift rows missing");

    await expect(
      service.restore({
        tenantId: "tenant-a",
        domain: "example.invalid",
        recordKey: managed.recordKey,
        expectedCurrentValues: ["stale-value"],
        actor: "operator@example.invalid",
        at: "2026-08-24T01:00:00.000Z",
        operationId: "01K3C000000000000000000001",
      }),
    ).rejects.toThrow("changed since confirmation");
    await expect(
      service.restore({
        tenantId: "tenant-a",
        domain: "example.invalid",
        recordKey: unmanaged.recordKey,
        expectedCurrentValues: unmanaged.current.values,
        actor: "operator@example.invalid",
        at: "2026-08-24T01:00:00.000Z",
        operationId: "01K3C000000000000000000002",
      }),
    ).rejects.toThrow("not managed");
    expect(apply).not.toHaveBeenCalled();
    expect(repository.appendRestore).not.toHaveBeenCalled();
  });

  it("reserves before publishing, does not republish a verified retry, and rejects conflicting reuse", async () => {
    const repository = memoryRepository();
    const apply = vi.fn(() =>
      Promise.resolve({ status: "verified" as const, observedValues: ["v=DMARC1;"] }),
    );
    const service = createManagedRecordService(repository, [
      { tenantId: "tenant-a", recordKind: "external-authorization", apply },
    ]);
    const [managed] = await service.list("tenant-a", "example.invalid");
    if (managed === undefined) throw new Error("managed record missing");
    const input = {
      tenantId: "tenant-a",
      domain: "example.invalid",
      recordKey: managed.recordKey,
      expectedCurrentValues: ["v=DMARC1; p=reject"],
      proposedValues: ["v=DMARC1;"],
      actor: "operator@example.invalid",
      at: "2026-08-24T01:00:00.000Z",
      operationId: "01K3C000000000000000000003",
    };
    await service.apply(input);
    repository.reserveOperation.mockResolvedValueOnce({
      status: "already-verified",
      firstAttemptAt: input.at,
    });
    await service.apply(input);
    repository.reserveOperation.mockResolvedValueOnce({
      status: "conflict",
      firstAttemptAt: input.at,
    });
    await expect(service.apply(input)).rejects.toThrow("conflicts");
    expect(apply).toHaveBeenCalledTimes(1);
    expect(repository.reserveOperation).toHaveBeenCalledTimes(3);
  });

  it("repairs a missing managed-record ledger on an already-verified retry", async () => {
    const repository = memoryRepository();
    repository.reserveOperation.mockResolvedValueOnce({
      status: "already-verified",
      firstAttemptAt: "2026-08-24T00:55:00.000Z",
    });
    const apply = vi.fn();
    const service = createManagedRecordService(repository, [
      { tenantId: "tenant-a", recordKind: "external-authorization", apply },
    ]);
    const [managed] = await service.list("tenant-a", "example.invalid");
    if (managed === undefined) throw new Error("managed record missing");

    await expect(
      service.apply({
        tenantId: "tenant-a",
        domain: "example.invalid",
        recordKey: managed.recordKey,
        expectedCurrentValues: ["v=DMARC1; p=reject"],
        proposedValues: ["v=DMARC1;"],
        actor: "operator@example.invalid",
        at: "2026-08-24T01:00:00.000Z",
        operationId: "01K3C000000000000000000004",
      }),
    ).resolves.toMatchObject({ status: "verified", observedValues: ["v=DMARC1;"] });

    expect(apply).not.toHaveBeenCalled();
    expect(repository.appendRestore).toHaveBeenCalledOnce();
    expect(repository.appendRestore).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: "01K3C000000000000000000004",
        previousValue: "v=DMARC1; p=reject",
        newValue: "v=DMARC1;",
        at: "2026-08-24T00:55:00.000Z",
      }),
    );
  });
});

function memoryRepository(): ManagedRecordRepository & {
  appendRestore: ReturnType<typeof vi.fn>;
  reserveOperation: ReturnType<typeof vi.fn>;
} {
  return {
    loadComparison: vi.fn(() => Promise.resolve(comparison)),
    reserveOperation: vi.fn(() =>
      Promise.resolve({
        status: "reserved" as const,
        firstAttemptAt: "2026-08-24T01:00:00.000Z",
      }),
    ),
    appendRestore: vi.fn(() => Promise.resolve("appended" as const)),
  };
}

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
          const result = sqlite.prepare(sql).run(...sqliteBindings(bindings));
          return Promise.resolve({ meta: { changes: Number(result.changes) } });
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
