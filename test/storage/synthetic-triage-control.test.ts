import { describe, expect, it, vi } from "vitest";

import {
  resolveSyntheticTriageControl,
  type SyntheticTriageControlDatabase,
  type SyntheticTriageSqlCommand,
} from "../../src/storage/synthetic-triage-control";

const OBJECT_KEY = "raw/dmarc-aggregate/2026-08-29/01K3VTEST00000000000000000.xml";
const RESOLVED_AT = "2026-08-29T12:00:00.000Z";

describe("synthetic triage control resolution", () => {
  it("atomically resolves only the exact tenant-owned broken-invariant pair and audits it", async () => {
    const database = fakeDatabase({ batchChanges: [2, 1], rows: resolvedRows() });

    await expect(
      resolveSyntheticTriageControl(database, {
        tenantId: "tenant-a",
        r2Key: OBJECT_KEY,
        resolvedAt: RESOLVED_AT,
      }),
    ).resolves.toEqual({
      status: "resolved",
      reason: "deployed-browser-synthetic-control",
      rows: expectedRows(),
    });

    expect(database.batch).toHaveBeenCalledOnce();
    const commands = database.batch.mock.calls[0]?.[0];
    expect(commands).toHaveLength(2);
    expect(commands?.[0]?.sql).toContain("kind = 'processing-failure'");
    expect(commands?.[0]?.sql).toContain("attachment_index = 0");
    expect(commands?.[0]?.sql).toContain("kind = 'dead-letter'");
    expect(commands?.[0]?.sql).toContain("attachment_index = -1");
    expect(commands?.[0]?.sql).toContain("error_code = 'broken-invariant'");
    expect(commands?.[0]?.sql).toContain("COUNT(*) = 2");
    expect(commands?.[0]?.sql).toContain("reprocess_status != 'resolved'");
    expect(commands?.[0]?.sql).toContain("receipt.ingest_origin = 'operator-upload'");
    expect(commands?.[0]?.sql).toContain("NOT EXISTS");
    expect(commands?.[0]?.sql).toContain("RETURNING id");
    expect(commands?.[1]?.sql).toContain("INSERT INTO synthetic_triage_resolution");
    expect(commands?.[1]?.sql).toContain("ON CONFLICT (tenant_id, r2_key) DO NOTHING");
    expect(commands?.[1]?.sql).toContain("RETURNING tenant_id");
    expect(
      commands?.every((command: SyntheticTriageSqlCommand) => command.params.includes("tenant-a")),
    ).toBe(true);
    expect(
      commands?.every((command: SyntheticTriageSqlCommand) => command.params.includes(OBJECT_KEY)),
    ).toBe(true);
  });

  it.each(["zero", "one", "more-than-two"])(
    "rejects %s matching rows without reporting a mutation",
    async () => {
      const database = fakeDatabase({ batchChanges: [0, 0], rows: [] });

      await expect(
        resolveSyntheticTriageControl(database, {
          tenantId: "tenant-a",
          r2Key: OBJECT_KEY,
          resolvedAt: RESOLVED_AT,
        }),
      ).resolves.toEqual({ status: "cardinality-mismatch" });
    },
  );

  it("cannot read a foreign tenant's matching resolution during idempotency read-back", async () => {
    const database = fakeDatabase({ batchChanges: [0, 0], rows: [] });

    await expect(
      resolveSyntheticTriageControl(database, {
        tenantId: "tenant-a",
        r2Key: OBJECT_KEY,
        resolvedAt: RESOLVED_AT,
      }),
    ).resolves.toEqual({ status: "cardinality-mismatch" });

    const read = database.all.mock.calls[0]?.[0];
    expect(read?.sql).toContain("resolution.tenant_id = triage.tenant_id");
    expect(read?.sql).toContain("resolution.r2_key = triage.r2_key");
    expect(read?.sql).toContain("WHERE triage.tenant_id = ?");
    expect(read?.params).toEqual(["tenant-a", OBJECT_KEY]);
  });

  it("is idempotent only when the audit row and both resolved rows still match", async () => {
    const database = fakeDatabase({ batchChanges: [0, 0], rows: resolvedRows() });

    await expect(
      resolveSyntheticTriageControl(database, {
        tenantId: "tenant-a",
        r2Key: OBJECT_KEY,
        resolvedAt: "2026-08-29T12:01:00.000Z",
      }),
    ).resolves.toEqual({
      status: "already-resolved",
      reason: "deployed-browser-synthetic-control",
      rows: expectedRows(),
    });
  });

  it("fails closed when a batch reports an impossible partial mutation", async () => {
    const database = fakeDatabase({ batchChanges: [2, 0], rows: [] });

    await expect(
      resolveSyntheticTriageControl(database, {
        tenantId: "tenant-a",
        r2Key: OBJECT_KEY,
        resolvedAt: RESOLVED_AT,
      }),
    ).rejects.toThrow("synthetic triage resolution transaction was inconsistent");
  });
});

function fakeDatabase(input: {
  readonly batchChanges: readonly [number, number];
  readonly rows: readonly unknown[];
}): SyntheticTriageControlDatabase & {
  readonly batch: ReturnType<typeof vi.fn>;
  readonly all: ReturnType<typeof vi.fn>;
} {
  const batch = vi.fn((_commands: readonly SyntheticTriageSqlCommand[]) =>
    Promise.resolve(input.batchChanges.map((changes) => ({ changes }))),
  );
  const all = vi.fn((_command: SyntheticTriageSqlCommand) => Promise.resolve(input.rows));
  return { batch, all } as unknown as SyntheticTriageControlDatabase & {
    readonly batch: ReturnType<typeof vi.fn>;
    readonly all: ReturnType<typeof vi.fn>;
  };
}

function resolvedRows() {
  return [
    {
      tenant_id: "tenant-a",
      r2_key: OBJECT_KEY,
      kind: "processing-failure",
      attachment_index: 0,
      error_code: "broken-invariant",
      reprocess_status: "resolved",
      resolved_at: RESOLVED_AT,
      reason: "deployed-browser-synthetic-control",
      audit_resolved_at: RESOLVED_AT,
    },
    {
      tenant_id: "tenant-a",
      r2_key: OBJECT_KEY,
      kind: "dead-letter",
      attachment_index: -1,
      error_code: "broken-invariant",
      reprocess_status: "resolved",
      resolved_at: RESOLVED_AT,
      reason: "deployed-browser-synthetic-control",
      audit_resolved_at: RESOLVED_AT,
    },
  ];
}

function expectedRows() {
  return [
    {
      kind: "processing-failure",
      attachmentIndex: 0,
      errorCode: "broken-invariant",
      status: "resolved",
      resolvedAt: RESOLVED_AT,
    },
    {
      kind: "dead-letter",
      attachmentIndex: -1,
      errorCode: "broken-invariant",
      status: "resolved",
      resolvedAt: RESOLVED_AT,
    },
  ];
}
