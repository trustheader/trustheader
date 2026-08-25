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
    const restore = vi.fn(() => Promise.resolve({ status: "restored" as const }));
    const service = createManagedRecordService(repository, [
      { recordKind: "external-authorization", restore },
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
      }),
    ).resolves.toMatchObject({ status: "restored", restoredValue: "v=DMARC1;" });

    expect(restore).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "tenant-a",
        previousValue: "v=DMARC1;",
        currentValue: "v=DMARC1; p=reject",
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
    const restore = vi.fn(() => Promise.resolve({ status: "restored" as const }));
    const service = createManagedRecordService(repository, [
      { recordKind: "external-authorization", restore },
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
      }),
    ).rejects.toThrow("not managed");
    expect(restore).not.toHaveBeenCalled();
    expect(repository.appendRestore).not.toHaveBeenCalled();
  });
});

function memoryRepository(): ManagedRecordRepository & {
  appendRestore: ReturnType<typeof vi.fn>;
} {
  return {
    loadComparison: vi.fn(() => Promise.resolve(comparison)),
    appendRestore: vi.fn(() => Promise.resolve()),
  };
}
