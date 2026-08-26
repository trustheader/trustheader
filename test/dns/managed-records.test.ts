import { describe, expect, it, vi } from "vitest";

import {
  createManagedRecordService,
  type ManagedRecordComparison,
  type ManagedRecordRepository,
} from "../../src/dns/managed-records";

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
    repository.reserveOperation.mockResolvedValueOnce("already-verified");
    await service.apply(input);
    repository.reserveOperation.mockResolvedValueOnce("conflict");
    await expect(service.apply(input)).rejects.toThrow("conflicts");
    expect(apply).toHaveBeenCalledTimes(1);
    expect(repository.reserveOperation).toHaveBeenCalledTimes(3);
  });
});

function memoryRepository(): ManagedRecordRepository & {
  appendRestore: ReturnType<typeof vi.fn>;
  reserveOperation: ReturnType<typeof vi.fn>;
} {
  return {
    loadComparison: vi.fn(() => Promise.resolve(comparison)),
    reserveOperation: vi.fn(() => Promise.resolve("reserved" as const)),
    appendRestore: vi.fn(() => Promise.resolve("appended" as const)),
  };
}
