import { describe, expect, it, vi } from "vitest";

import {
  cleanupCandidate,
  createD1DomainCleanupStore,
  processCleanupCandidate,
  type DomainCleanupStore,
} from "../../src/data/domain-cleanup";

describe("domain authorization cleanup store", () => {
  it("removes the domain and durably upserts a pending cleanup candidate in one batch", async () => {
    const batch = vi.fn(() =>
      Promise.resolve([
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
        { meta: { changes: 1 } },
      ]),
    );
    const prepare = vi.fn((sql: string) => {
      const statement = {
        sql,
        bindings: [] as unknown[],
        bind: vi.fn((...values: unknown[]) => {
          statement.bindings = values;
          return statement;
        }),
        all: vi.fn(),
        first: vi.fn(() => Promise.resolve({ domain: "example.invalid" })),
      };
      return statement;
    });
    const store = createD1DomainCleanupStore({ prepare, batch } as never);

    await expect(
      store.removeAndEnqueue("tenant-a", "example.invalid", {
        recordName: "example.invalid._report._dmarc.reports.example.invalid",
        recordValue: "v=DMARC1;",
        policyDomain: "example.invalid",
        reportingDomain: "reports.example.invalid",
        now: "2026-08-19T00:00:00.000Z",
      }),
    ).resolves.toBe(true);
    // Snapshot deletion and the cleanup enqueue share the removal transaction.
    const batches = (batch.mock.calls as unknown as [{ sql: string; bindings: unknown[] }[]][]).map(
      ([statements]) => statements,
    );
    const holding = (pattern: RegExp) =>
      batches.flatMap((statements, index) =>
        statements.some((statement) => pattern.test(statement.sql)) ? [index] : [],
      );
    const finalBatch = batches.at(-1) ?? [];
    expect(finalBatch).toHaveLength(8);
    expect(holding(/DELETE FROM monitored_domain/)).toEqual([batches.length - 1]);
    expect(holding(/INSERT INTO dns_authorization_cleanup/)).toEqual([batches.length - 1]);
    expect(holding(/UPDATE alert_rule/)).toEqual([batches.length - 1]);
    expect(holding(/UPDATE export_schedule/)).toEqual([batches.length - 1]);
    expect(holding(/DELETE FROM dkim_selector_provenance/)).toEqual([batches.length - 1]);
    expect(holding(/DELETE FROM domain_change/)).toEqual([batches.length - 1]);
    const enqueueStatement = finalBatch.find((statement) =>
      /INSERT INTO dns_authorization_cleanup/.test(statement.sql),
    );
    expect(enqueueStatement?.bindings[0]).toBe("tenant-a");
  });

  it("binds the tenant before cleanup status fields when marking a candidate complete", async () => {
    const run = vi.fn(() => Promise.resolve());
    const statement = {
      bind: vi.fn(() => ({ run })),
    };
    const prepare = vi.fn((sql: string) => {
      void sql;
      return statement;
    });
    const store = createD1DomainCleanupStore({ prepare } as never);
    const candidate = cleanupCandidate({
      tenantId: "tenant-b",
      recordName: "example.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1;",
      policyDomain: "example.invalid",
      reportingDomain: "reports.example.invalid",
      now: "2026-08-19T00:00:00.000Z",
    });

    await store.complete(candidate, "2026-08-19T00:01:00.000Z");

    expect(prepare.mock.calls[0]?.[0]).toContain("status = ?2");
    expect(statement.bind).toHaveBeenCalledWith(
      "tenant-b",
      "completed",
      0,
      candidate.nextAttemptAt,
      null,
      "2026-08-19T00:01:00.000Z",
      "2026-08-19T00:01:00.000Z",
      candidate.recordName,
      candidate.recordValue,
    );
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("cleanup processing", () => {
  it("retains a cross-tenant active reference without deleting it from the provider", async () => {
    const retain = vi.fn(() => Promise.resolve());
    const store = {
      hasCentralReference: vi.fn(() => Promise.resolve(true)),
      retain,
      complete: vi.fn(() => Promise.resolve()),
      retry: vi.fn(() => Promise.resolve()),
    } as unknown as DomainCleanupStore;
    const publisher = {
      publish: vi.fn(),
      remove: vi.fn(() => Promise.resolve({ status: "deleted" as const })),
    };
    const candidate = cleanupCandidate({
      recordName: "example.invalid._report._dmarc.reports.example.invalid",
      recordValue: "v=DMARC1;",
      policyDomain: "example.invalid",
      reportingDomain: "reports.example.invalid",
      now: "2026-08-19T00:00:00.000Z",
    });

    await processCleanupCandidate(store, publisher, candidate, candidate.createdAt);

    expect(publisher.remove).not.toHaveBeenCalled();
    expect(retain.mock.calls).toEqual([[candidate, candidate.createdAt]]);
  });
});

it("checks inactive central domains as shared references before provider deletion", async () => {
  const all = vi.fn(() =>
    Promise.resolve({
      results: [{ domain: "other.invalid", ingest_mode: "central" }],
    }),
  );
  const statement = {
    bind: vi.fn(() => ({ all })),
  };
  const prepare = vi.fn(() => statement);
  const store = createD1DomainCleanupStore({ prepare } as never);

  await expect(store.hasCentralReference("other.invalid", "reports.example.invalid")).resolves.toBe(
    true,
  );
  expect(prepare).toHaveBeenCalledWith(expect.not.stringContaining("is_active = 1"));
});
